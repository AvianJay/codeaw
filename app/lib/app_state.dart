import 'dart:async';

import 'package:flutter/material.dart';

import 'data/app_updater.dart';
import 'data/android_live_activity.dart';
import 'data/bridge_client.dart';
import 'data/companion.dart';
import 'data/cpa_usage.dart';
import 'data/data_saver.dart';
import 'data/host.dart';
import 'data/execution_view.dart';
import 'data/history_cache.dart';
import 'data/notifications.dart';
import 'data/live_activity.dart';
import 'data/session_controller.dart';
import 'data/sessions_model.dart';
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
       _createClient = createClient ?? BridgeClient.new;

  final HostStore store;
  final LocalNotifier notifier;
  final LiveActivityController liveActivity;
  Future<void>? _platformInitialization;
  final AppUpdater updater;
  final LiveActivityTracker androidLiveActivity;
  final MobileNetworkMonitor network;
  final BridgeClient Function(HostConfig) _createClient;
  List<HostConfig> _hosts = const [];
  bool _changingHost = false;
  List<HostConfig> get hosts => List.unmodifiable(_hosts);
  HostConfig? host;
  BridgeClient? client;
  SessionHub? hub;
  SessionsModel? sessions;
  TerminalHub? terminals;
  RemoteDesktopController? desktop;
  CpaController? cpa;

  /// The bridge's built-in companion (settings, memory, schedules).
  CompanionApi? companion;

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
    _hosts = library.hosts;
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
    final next = [..._hosts];
    var index = next.indexWhere((saved) => saved.sameComputer(h));
    if (index < 0) {
      index = next.length;
      next.add(h);
    } else {
      next[index] = h;
    }
    _changingHost = true;
    try {
      await store.save(HostLibrary(hosts: next, activeIndex: index));
      _hosts = next;
      _unbind();
      _bind(h);
      notifyListeners();
    } finally {
      _changingHost = false;
    }
  }

  Future<void> forget() async {
    final current = host;
    if (current == null) return;
    final next = _hosts.where((saved) => !saved.sameComputer(current)).toList();
    _changingHost = true;
    try {
      await store.save(HostLibrary(hosts: next));
      _hosts = next;
      _unbind();
      host = null;
      await HistoryCache(current).clear();
      if (next.isNotEmpty) _bind(next.first);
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
    hub = SessionHub(c, dataSaver: () => dataSaver);
    sessions = SessionsModel(c, cache: hub!.cache);
    liveActivity.bind(c);
    androidLiveActivity.bind(c, sessions!, hub!);
    terminals = TerminalHub(c);
    companion = CompanionApi(c)..addListener(_onCompanion);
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
          !identical(client, c) ||
          !c.isOnline ||
          identical(host, c.host)) {
        return;
      }
      host = c.host;
      _hosts = [
        for (final saved in _hosts)
          if (saved.sameComputer(c.host)) c.host else saved,
      ];
      unawaited(
        store
            .save(
              HostLibrary(hosts: _hosts, activeIndex: _hosts.indexOf(c.host)),
            )
            .catchError((Object _) {}),
      );
    });
  }

  void _unbind() {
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
