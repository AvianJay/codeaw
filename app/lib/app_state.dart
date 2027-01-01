import 'dart:async';

import 'package:flutter/material.dart';

import 'data/app_updater.dart';
import 'data/android_live_activity.dart';
import 'data/bridge_client.dart';
import 'data/companion.dart';
import 'data/memory_api.dart';
import 'data/cpa_usage.dart';
import 'data/data_saver.dart';
import 'data/host.dart';
import 'data/execution_view.dart';
import 'data/history_cache.dart';
import 'data/notifications.dart';
import 'data/live_activity.dart';
import 'data/session_controller.dart';
import 'data/sessions_model.dart';
import 'data/subbridges.dart';
import 'data/terminal_controller.dart';
import 'data/remote_desktop_controller.dart';

/// App-wide state: saved computers and the objects bound to the selected bridge.
class AppState extends ChangeNotifier {
  AppState(
    this.store, {
    required void Function(String sessionId) openSession,
    BridgeClient Function(HostConfig)? createClient,
    AppUpdater? updater,
    LiveActivityController? liveActivity,
    LiveActivityTracker? androidLiveActivity,
    MobileNetworkMonitor? network,
  }) : notifier = LocalNotifier(openSession),
       network = network ?? const MobileNetworkMonitor(),
       updater = updater ?? AppUpdater(),
       liveActivity = liveActivity ?? LiveActivityController(),
       androidLiveActivity = androidLiveActivity ?? LiveActivityTracker(),
       _createClient = createClient ?? BridgeClient.new {
    notifier.onOpenBridgeSession = (id, session) => unawaited(openBridgeSession(id, session));
  }

  final HostStore store;
  final LocalNotifier notifier;
  final LiveActivityController liveActivity;
  Future<void>? _platformInitialization;
  final AppUpdater updater;
  final LiveActivityTracker androidLiveActivity;
  final MobileNetworkMonitor network;
  final BridgeClient Function(HostConfig) _createClient;
  HostLibrary _library = HostLibrary();
  bool _changingHost = false;
  Future<void>? _syncWrite;
  List<HostConfig> get hosts => _library.hosts;
  HostConfig? host;

  /// Host names are not unique (e.g. a fleet of identical Linux images).
  String bridgeLabel(HostConfig item) {
    final name = identical(item, host) ? client?.bridgeHost ?? item.name : item.name;
    final id = item.bridgeId;
    if (id == null || !hosts.any((h) => h.bridgeId != id && h.name == name)) return name;
    return '$name · ${id.length > 6 ? id.substring(id.length - 6) : id}';
  }

  String? get activeBridgeLabel => host == null ? null : bridgeLabel(host!);
  bool get showBridgeOwner => hosts.length > 1 || host?.importedFrom != null;

  BridgeClient? client;
  SubbridgeController? subbridges;
  SessionHub? hub;
  SessionsModel? sessions;
  TerminalHub? terminals;
  RemoteDesktopController? desktop;
  CpaController? cpa;

  /// The bridge's built-in companion (settings, memory, schedules).
  CompanionApi? companion;

  /// Memories and past conversations of all agents.
  MemoryApi? memory;

  /// The companion's main chat, which opens on the companion screen.
  String? get companionHome => companion?.info?.homeSessionId ?? client?.companion?.homeSessionId;

  /// Where a chat opens: the companion's main chat has its own screen.
  String routeForSession(String id) =>
      id.isNotEmpty && id == companionHome ? '/companion' : '/session?id=${Uri.encodeQueryComponent(id)}';
  StreamSubscription<void>? _cpaReconnect;
  bool loaded = false;
  ThemeMode themeMode = ThemeMode.system;
  Future<void> setThemeMode(ThemeMode mode) async {
    await store.saveAppearance(mode.name);
    themeMode = mode;
    notifyListeners();
  }

  final _views = {true: ExecutionView.summary, false: ExecutionView.detailed};
  ExecutionView executionView(String agent) => _views[agent == 'companion']!;
  Future<void> setExecutionView(String agent, ExecutionView view) async {
    final companion = agent == 'companion';
    _views[companion] = view;
    notifyListeners();
    await store.saveExecutionView(companion, view.name);
  }

  DataSaverMode dataSaverMode = DataSaverMode.off;

  /// Whether the phone is on a mobile network. Only watched while [dataSaverMode] follows it,
  /// and `null` until the platform has answered.
  bool? onMobileNetwork;
  StreamSubscription<bool>? _networkWatch;

  /// Smaller history pages, tool output and images on request (mobile data).
  bool get dataSaver => switch (dataSaverMode) {
    DataSaverMode.off => false,
    DataSaverMode.on => true,
    DataSaverMode.mobile => onMobileNetwork ?? false,
  };

  Future<void> setDataSaverMode(DataSaverMode mode) async {
    await store.saveDataSaver(mode);
    dataSaverMode = mode;
    _followNetwork();
    notifyListeners();
  }

  void _followNetwork() {
    if (dataSaverMode != DataSaverMode.mobile || !network.supported) {
      _networkWatch?.cancel();
      _networkWatch = null;
      onMobileNetwork = null;
      return;
    }
    _networkWatch ??= network.watch().listen((mobile) {
      if (mobile == onMobileNetwork) return;
      onMobileNetwork = mobile;
      notifyListeners();
    }, onError: (Object _) {});
  }

  /// Editing a sent message replaces the original chat instead of keeping it beside the branch.
  bool editReplace = false;
  Future<void> setEditReplace(bool replace) async {
    editReplace = replace;
    notifyListeners();
    await store.saveEditReplace(replace);
  }

  /// A pairing link received before/while the pair screen is shown (QR scanned by the system camera).
  PairingLink? pendingPairing;

  bool get paired => host != null;

  Future<void> load() async {
    final library = await store.load();
    final appearance = await store.loadAppearance();
    dataSaverMode = await store.loadDataSaver();
    for (final group in _views.keys.toList()) {
      try {
        final saved = await store.loadExecutionView(group);
        _views[group] = ExecutionView.values.where((v) => v.name == saved).firstOrNull ?? _views[group]!;
      } catch (_) { /* Preferences may be unavailable on this device. */ }
    }
    _followNetwork();
    editReplace = await store.loadEditReplace();
    themeMode =
        ThemeMode.values.where((mode) => mode.name == appearance).firstOrNull ??
        ThemeMode.system;
    _library = library;
    final h = library.activeHost;
    if (h != null) _bind(h);
    loaded = true;
    notifyListeners();
  }

  /// Optional native services must not block the saved chats or the first frame.
  Future<void> initializePlatformFeatures() =>
      _platformInitialization ??= Future.wait([
        notifier.init(),
        liveActivity.initialize(),
        androidLiveActivity.load(),
      ]);

  Future<void> setHost(HostConfig h) async {
    if (identical(host, h)) return;
    if (_changingHost) throw StateError('正在切換電腦');
    _changingHost = true;
    try {
      // A completed revocation must win over a stale row from a host sheet.
      // Wait only for a keyring write, never for a remote network request.
      if (_syncWrite != null) await _syncWrite;
      if (h.importedFrom != null) {
        final current = hosts.where((item) => item.bridgeId == h.bridgeId &&
            item.deviceId == h.deviceId && item.importedFrom == h.importedFrom &&
            item.token == h.token).firstOrNull;
        if (current == null) throw StateError('裝置授權已改變');
        h = current;
      }
      final next = _library.select(h);
      await store.save(next);
      _library = next;
      _unbind();
      _bind(h);
      notifyListeners();
    } finally {
      _changingHost = false;
    }
  }

  /// A notification may outlive the connection that delivered it. Never open
  /// its local session ID against a different (or now forgotten) computer.
  Future<void> openBridgeSession(String bridgeId, String sessionId) async {
    final saved = hosts.where((h) => h.bridgeId == bridgeId).firstOrNull;
    if (saved == null || _changingHost || sessionId.isEmpty) return;
    try {
      await setHost(saved);
    } catch (_) {
      return;
    }
    if (host?.bridgeId == bridgeId) notifier.onOpenSession(sessionId);
  }

  /// The inbox never owns a live client. Resolve against current secure
  /// storage state, then wait for initialize before opening a host-local ID.
  Future<bool> activateInboxHost(HostConfig owner) async {
    final saved = hosts.where((h) => h.bridgeId == owner.bridgeId &&
        h.deviceId == owner.deviceId && h.token == owner.token).firstOrNull;
    if (saved == null || saved.bridgeId == null || _changingHost) return false;
    try {
      await setHost(saved);
      final selected = client;
      if (selected == null || selected.host.bridgeId != owner.bridgeId) return false;
      if (!selected.isOnline) {
        selected.reconnectNow();
        await selected.connected.first.timeout(const Duration(seconds: 15));
      }
      return client == selected && selected.isOnline &&
          selected.supportsSubbridges && selected.host.bridgeId == owner.bridgeId;
    } catch (_) {
      return false;
    }
  }

  Future<void> forget() async {
    final current = host;
    if (current == null) return;
    if (_changingHost) throw StateError('正在切換電腦');
    _changingHost = true;
    try {
      if (_syncWrite != null) await _syncWrite;
      final next = _library.forgetCurrent();
      final removed = hosts.where((h) => !next.hosts.contains(h)).toList();
      await store.save(next);
      _library = next;
      _unbind();
      host = null;
      for (final item in removed) {
        await HistoryCache(item).clear();
      }
      if (next.activeHost case final h?) _bind(h);
      notifyListeners();
    } finally {
      _changingHost = false;
    }
  }

  String? _lastHome;
  void _onCompanion() {
    if (_lastHome == companionHome) return;
    _lastHome = companionHome;
    notifyListeners();
  }

  void _bind(HostConfig h) {
    host = h;
    final c = _createClient(h)..start();
    client = c;
    subbridges = SubbridgeController(c, () => _library, (next) async {
      if (_changingHost || client != c || next.activeHost != host) return;
      final previous = _library;
      final write = _syncWrite = store.save(next);
      try {
        await write;
        if (client != c || previous != _library) return;
        _library = next;
        notifyListeners();
      } finally {
        if (identical(write, _syncWrite)) _syncWrite = null;
      }
      for (final removed in previous.hosts) {
        if (!next.hosts.any((h) => h.token == removed.token)) {
          await HistoryCache(removed).clear();
        }
      }
    });
    hub = SessionHub(c, dataSaver: () => dataSaver);
    sessions = SessionsModel(c, cache: hub!.cache);
    liveActivity.bind(c);
    androidLiveActivity.bind(c, sessions!, hub!);
    terminals = TerminalHub(c);
    companion = CompanionApi(c)..addListener(_onCompanion);
    memory = MemoryApi(c);
    desktop = RemoteDesktopController(h, store, dataSaver: () => dataSaver);
    final usage = CpaController(
      onQuotaRecovered: hub!.continueAfterQuota,
      request: (method, params) async {
        if (!c.isOnline) throw StateError('請先連上電腦 bridge');
        return c.request(method, params);
      },
    )..startAutoRefresh();
    hub!.onQuotaBlocked = usage.markProviderUnavailable;
    cpa = usage;
    unawaited(usage.initialize());
    _cpaReconnect = c.connected.listen((_) => usage.refreshIfActive());
    notifier.watch(
      c,
      (id) => c.agent(id)?.name ?? id,
      (id) => sessions?.byId(id)?.displayTitle,
    );
    // Remember which URL worked so the next start tries it first.
    c.addListener(() {
      if (_changingHost ||
          _syncWrite != null ||
          !identical(client, c) ||
          !c.isOnline ||
          identical(host, c.host)) {
        return;
      }
      host = c.host;
      _library = _library.select(c.host);
      unawaited(store.save(_library).catchError((Object _) {}));
    });
  }

  void _unbind() {
    subbridges?.dispose();
    subbridges = null;
    liveActivity.unbind();
    androidLiveActivity.unbind();
    notifier.unwatch();
    _cpaReconnect?.cancel();
    _cpaReconnect = null;
    cpa?.dispose();
    cpa = null;
    hub?.dispose();
    sessions?.dispose();
    terminals?.dispose();
    desktop?.dispose();
    desktop = null;
    companion?.removeListener(_onCompanion);
    companion?.dispose();
    _lastHome = null;
    companion = null;
    memory?.dispose();
    memory = null;
    client?.dispose();
    hub = null;
    sessions = null;
    terminals = null;
    client = null;
  }

  @override
  void dispose() {
    _unbind();
    _networkWatch?.cancel();
    notifier.dispose();
    liveActivity.dispose();
    androidLiveActivity.dispose();
    updater.dispose();
    super.dispose();
  }
}

class AppScope extends InheritedNotifier<AppState> {
  const AppScope({super.key, required AppState state, required super.child})
    : super(notifier: state);

  static AppState of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<AppScope>()!.notifier!;

  /// Read without subscribing to rebuilds.
  static AppState read(BuildContext context) =>
      context.getInheritedWidgetOfExactType<AppScope>()!.notifier!;
}
