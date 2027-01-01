import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:file_selector/file_selector.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import '../acp/jsonrpc.dart';
import 'bridge_socket.dart';
import 'secure_transport.dart';
import 'bridge_frame.dart';
import 'companion.dart';
import 'host.dart';
import 'models.dart';
import 'upload_progress.dart';
import 'file_download.dart';
import 'file_download_web.dart'
    if (dart.library.io) 'file_download_io.dart'
    as file_download;
import 'upload_transport_web.dart'
    if (dart.library.io) 'upload_transport_io.dart'
    as upload_transport;

export 'upload_progress.dart';

/// Only identifiers and review metadata cross the global Inbox boundary.
class InboxEntry {
  const InboxEntry(this.sessionId, this.kind, this.operationId, this.revision, this.timestamp, {this.runId});
  final String? runId;
  final String sessionId;
  final String kind;
  final String? operationId;
  final int revision;
  final int timestamp;

  static Iterable<InboxEntry> parse(Map data) sync* {
    for (final key in ['pending', 'uncertain']) {
      final rows = data[key];
      if (rows is! List) continue;
      for (final row in rows.whereType<Map>()) {
        final uncertain = key == 'uncertain';
        final id = row['sessionId'];
        final kind = row[uncertain ? 'capability' : 'kind'];
        final op = row['operationId'];
        final time = row[uncertain ? 'updatedAt' : 'expiresAt'];
        if (id is! String || kind is! String || time is! int || row['revision'] is! int || (uncertain && op is! String)) continue;
        yield InboxEntry(id, kind, uncertain ? op as String : null, row['revision'] as int, time, runId: row['runId'] is String ? row['runId'] as String : null);
      }
    }
  }
}

enum ConnStatus { offline, connecting, online }

/// Live status of the bridge's unattended update pipeline.
class BridgeUpdateInfo {
  const BridgeUpdateInfo({
    required this.state,
    required this.installedVersion,
    required this.updateAvailable,
    required this.message,
    this.progress,
    this.releaseVersion,
  });

  final String state;
  final String installedVersion;
  final bool updateAvailable;
  final String message;
  final double? progress;
  final String? releaseVersion;

  bool get active =>
      state == 'checking' || state == 'downloading' || state == 'installing';

  static BridgeUpdateInfo? fromJson(Object? value) {
    if (value is! Map) return null;
    final state = value['state'];
    final installed = value['installedVersion'];
    final available = value['updateAvailable'];
    final message = value['message'];
    if (state is! String ||
        installed is! String ||
        available is! bool ||
        message is! String) {
      return null;
    }
    final rawProgress = value['progress'];
    final progress = rawProgress is num
        ? rawProgress.toDouble().clamp(0, 1).toDouble()
        : null;
    return BridgeUpdateInfo(
      state: state,
      installedVersion: installed,
      updateAvailable: available,
      message: message,
      progress: progress,
      releaseVersion: value['releaseVersion'] is String
          ? value['releaseVersion'] as String
          : null,
    );
  }
}

/// A message addressed to one session (`session/update`, `_codeaw/event`, `_codeaw/replay`).
class SessionMessage {
  SessionMessage(this.method, this.params);
  final String method;
  final Map<String, dynamic> params;
  String get sessionId => params['sessionId'] as String? ?? '';
}

typedef ServerRequestHandler =
    Future<Object?> Function(
      String method,
      Map<String, dynamic> params,
      CancelToken token,
    );

/// Keeps one WebSocket to the bridge alive: connects, initializes, reconnects with backoff,
/// and exposes typed helpers. Session state lives in [SessionController]s.
class BridgeClient extends ChangeNotifier {
  BridgeClient(this.host);

  HostConfig host;
  ConnStatus status = ConnStatus.offline;
  String? lastError;
  String? activeUrl;
  List<AgentInfo> agents = const [];
  String? bridgeHost;
  bool supportsSubbridges = false;
  bool supportsProjectless = false;
  bool supportsInbox = false;
  bool supportsRunActivity = false;
  bool isViewing(String id) => _foreground && _activeSessionId == id;
  bool managedQuota = false;
  List<InboxEntry> inbox = const [];
  bool inboxUnavailable = false;
  int _refreshId = 0;

  Future<void> refreshInbox() async {
    if (!supportsInbox || !isOnline || _disposed) return;
    final id = ++_refreshId;
    try {
      final result = await request('_codeaw/inbox/list', {});
      if (_disposed || id != _refreshId || !isOnline) return;
      inbox = InboxEntry.parse(result as Map).toList();
      inboxUnavailable = false;
    } catch (_) {
      if (_disposed || id != _refreshId || !isOnline) return;
      inboxUnavailable = true;
    }
    notifyListeners();
  }

  Future<void> reconcile(InboxEntry item) async {
    if (!inbox.contains(item) || item.operationId == null || !isOnline) {
      throw StateError('Stale Inbox entry');
    }
    try {
      await request('_codeaw/inbox/reconcile', {
        'sessionId': item.sessionId,
        'operationId': item.operationId,
        'revision': item.revision,
      });
    } finally {
      await refreshInbox();
    }
  }

  /// The bridge's built-in companion, when the bridge has one.
  CompanionBrief? companion;

  /// The bridge can branch a chat from an edited, already sent message.
  /// Memories and past conversations of all agents (`_codeaw/memory/*`).
  bool supportsMemory = false;
  final _memoryChanges = StreamController<String>.broadcast();

  /// `memories`, `proposals`, `index` or `policy`.
  Stream<String> get memoryChanges => _memoryChanges.stream;
  bool supportsPromptEditing = false;
  bool supportsFileArchives = false;
  // Older Bridges predate these capability flags.
  bool supportsTerminal = true;
  bool supportsRemoteDesktop = true;
  bool supportsAutoAccept = false;
  bool supportsAgentManagement = false;
  bool supportsTermux = false;
  AutoAcceptConfig autoAccept = const AutoAcceptConfig();
  BridgeUpdateInfo? bridgeUpdate;

  // Synchronous on purpose: a replayed entry must reach its SessionController before the
  // `session/load` response does, or the response's lastSeq would mark it as a duplicate.
  final _messages = StreamController<SessionMessage>.broadcast(sync: true);
  final _activity = StreamController<Map<String, dynamic>>.broadcast(
    sync: true,
  );
  final _connected = StreamController<void>.broadcast();
  final _terminalEvents = StreamController<Map<String, dynamic>>.broadcast(
    sync: true,
  );

  /// Updates/events/replays for sessions.
  Stream<SessionMessage> get messages => _messages.stream;

  /// `_codeaw/activity`: state of every session, attached or not.
  Stream<Map<String, dynamic>> get activity => _activity.stream;

  /// Fires after every successful (re)connection + initialize.
  Stream<void> get connected => _connected.stream;
  Stream<Map<String, dynamic>> get terminalEvents => _terminalEvents.stream;

  ServerRequestHandler? onServerRequest;

  /// `_codeaw/notify`: an agent asked to tell the user something. Returns whether it
  /// was shown; the bridge pushes through ntfy unless a device confirms.
  bool Function(Map<String, dynamic> notice)? onNotice;

  JsonRpcPeer? _peer;
  WebSocketChannel? _ws;
  BridgeRoute? _verified;
  final _transport = http.Client();
  bool _running = false;
  bool _disposed = false;
  bool _foreground = true;
  String? _activeSessionId;
  Completer<void>? _wake;
  int _attempt = 0;

  bool get isOnline => status == ConnStatus.online;

  void start() {
    if (_running) return;
    _running = true;
    unawaited(_loop());
  }

  /// Skip the backoff wait (app came to the foreground, network changed, user pulled to refresh).
  void reconnectNow() {
    _attempt = 0;
    if (_wake != null && !_wake!.isCompleted) _wake!.complete();
  }

  Future<void> _loop() async {
    while (!_disposed) {
      final conn = await _connectOnce();
      if (_disposed) break;
      if (conn != null) {
        // Connected and later dropped: retry quickly.
        await conn.closed;
        _attempt = 0;
        if (_disposed) break;
      }
      final delay = Duration(
        milliseconds: [
          500,
          1000,
          2000,
          4000,
          8000,
          15000,
          30000,
        ][_attempt.clamp(0, 6)],
      );
      _attempt++;
      _wake = Completer<void>();
      await Future.any([Future<void>.delayed(delay), _wake!.future]);
    }
  }

  /// Returns the live connection (whose `closed` completes when it drops), or null if connecting failed.
  Future<({Future<void> closed})?> _connectOnce() async {
    _setStatus(ConnStatus.connecting);
    final errors = <String>[];
    for (final url in host.urls) {
      try {
        final route = await verifyRoute(host, url, _transport);
        if (_disposed) return null;
        final ws = connectBridgeSocket(route.wsUrl, host.token, pin: route.pin);
        _ws = ws;
        final done = Completer<void>();
        final peer = JsonRpcPeer(
          send: ws.sink.add,
          onRequest: _handleRequest,
          onNotification: _handleNotification,
        );
        ws.stream.listen(
          (data) {
            try {
              peer.handle(decodeBridgeFrame(data));
            } catch (_) {
              peer.close();
              unawaited(ws.sink.close());
            }
          },
          onDone: () {
            if (!done.isCompleted) done.complete();
          },
          onError: (Object _) {
            if (!done.isCompleted) done.complete();
          },
          cancelOnError: true,
        );
        _peer = peer;
        await ws.ready.timeout(const Duration(seconds: 8));
        if (_disposed) {
          peer.close();
          await ws.sink.close();
          return null;
        }
        final init =
            await peer
                    .request('initialize', {
                      'protocolVersion': 1,
                      'clientCapabilities': {
                        'elicitation': {'form': {}},
                        'session': {
                          'configOptions': {'boolean': {}},
                        },
                      },
                      'clientInfo': {
                        'name': 'codeaw-app',
                        'title': 'codeaw',
                        'version': '0.1.0',
                      },
                    })
                    .timeout(const Duration(seconds: 10))
                as Map<String, dynamic>;
        if (_disposed) {
          peer.close();
          await ws.sink.close();
          return null;
        }
        final meta = (init['_meta'] as Map?)?['codeaw'] as Map?;
        final bridgeId = meta?['bridgeId'] as String?;
        if (route.bridgeId != null && route.bridgeId != bridgeId) {
          throw RpcError(-32000, 'Bridge 識別碼不符');
        }
        supportsSubbridges = bridgeId != null && bridgeId.isNotEmpty;
        if ((supportsSubbridges || host.importedFrom != null) &&
            host.bridgeId != null && host.bridgeId != bridgeId) {
          throw RpcError(-32000, 'Bridge 識別碼不符，請確認網址及配對');
        }
        if (supportsSubbridges && host.bridgeId == null) {
          host = host.withUrls(host.urls, bridgeId: bridgeId);
        }
        agents = ((meta?['agents'] as List?) ?? const [])
            .whereType<Map<String, dynamic>>()
            .map(AgentInfo.fromJson)
            .toList();
        bridgeHost = meta?['host'] as String?;
        supportsInbox = meta?['inbox'] == true;
        supportsRunActivity = meta?['runActivity'] == true;
        managedQuota = meta?['managedQuota'] == true;
        supportsProjectless = meta?['projectless'] == true;
        companion = CompanionBrief.fromJson(meta?['companion']);
        supportsMemory = meta?['memory'] == true;
        supportsPromptEditing = meta?['editPrompts'] == true;
        supportsFileArchives = meta?['fileArchives'] == true;
        supportsTerminal = meta?['terminal'] != false;
        supportsRemoteDesktop = meta?['remoteDesktop'] != false;
        supportsAgentManagement = meta?['agentManagement'] == true;
        supportsTermux = meta?['termux'] == true;
        final autoAcceptConfig = AutoAcceptConfig.fromJson(meta?['autoAccept']);
        supportsAutoAccept = autoAcceptConfig != null;
        autoAccept = autoAcceptConfig ?? const AutoAcceptConfig();
        _setBridgeUpdate(BridgeUpdateInfo.fromJson(meta?['bridgeUpdate']));
        _verified = route;
        activeUrl = url;
        lastError = null;
        if (host.urls.first != url) {
          host = host.withUrls([url, ...host.urls.where((u) => u != url)]);
        }
        _setStatus(ConnStatus.online);
        peer.notify('_codeaw/client/state', _clientState());
        unawaited(refreshInbox());
        _connected.add(null);
        return (
          closed: done.future.then<void>((_) {
            peer.close();
            if (identical(_peer, peer)) {
              _peer = null;
              _ws = null;
              _setStatus(ConnStatus.offline);
            }
          }),
        );
      } catch (e) {
        if (_disposed) return null;
        errors.add(e is RpcError ? e.detail : '連線失敗（${e.runtimeType}）');
        _peer?.close();
        _peer = null;
        try {
          await _ws?.sink.close();
        } catch (_) {}
        _ws = null;
      }
    }
    lastError = errors.isEmpty ? null : errors.last;
    _setStatus(ConnStatus.offline);
    return null;
  }

  Future<Object?> _handleRequest(
    String method,
    Map<String, dynamic> params,
    CancelToken token,
  ) async {
    if (method == '_codeaw/notify') {
      return {'shown': !_disposed && (onNotice?.call(params) ?? false)};
    }
    final handler = onServerRequest;
    if (handler == null) throw RpcError(-32601, 'Method not found: $method');
    return handler(method, params, token);
  }

  void _handleNotification(String method, Map<String, dynamic> params) {
    if (_disposed) return;
    switch (method) {
      case 'session/update' ||
          '_codeaw/companion/personaChanged' ||
          '_codeaw/companion/play' ||
          '_codeaw/companion/pose' ||
          '_codeaw/event' ||
          '_codeaw/replay' ||
          '_codeaw/history/page' ||
          '_codeaw/session/auto_accept':
        _messages.add(SessionMessage(method, params));
      case '_codeaw/auto_accept':
        final updated = AutoAcceptConfig.fromJson(params);
        if (updated != null) {
          supportsAutoAccept = true;
          _setAutoAccept(updated);
        }
      case '_codeaw/memory/changed':
        _memoryChanges.add('${params['what'] ?? ''}');
      case '_codeaw/inbox/changed':
        unawaited(refreshInbox());
      case '_codeaw/activity':
        _activity.add(params);
      case '_codeaw/terminal/event':
        _terminalEvents.add(params);
      case '_codeaw/bridge/update':
        final update = BridgeUpdateInfo.fromJson(params);
        if (update != null) _setBridgeUpdate(update);
      case '_codeaw/agents/changed':
        final list = params['agents'];
        if (list is List) {
          agents = list
              .whereType<Map<String, dynamic>>()
              .map(AgentInfo.fromJson)
              .toList();
          notifyListeners();
        }
    }
  }

  void _setBridgeUpdate(BridgeUpdateInfo? value) {
    bridgeUpdate = value;
    if (!_disposed) notifyListeners();
  }

  void _setAutoAccept(AutoAcceptConfig value) {
    if (autoAccept == value) return;
    autoAccept = value;
    if (!_disposed) notifyListeners();
  }

  Future<AutoAcceptConfig> setBridgeAutoAccept({
    AutoAcceptMode? defaultMode,
    String? agentId,
    AutoAcceptMode? agentMode,
    bool clearAgent = false,
  }) async {
    final resp =
        await request('_codeaw/auto_accept/set', {
              if (defaultMode != null) 'default': defaultMode.id,
              if (agentId != null) ...{
                'agentId': agentId,
                'mode': clearAgent ? null : agentMode?.id,
              },
            })
            as Map<String, dynamic>;
    final updated = AutoAcceptConfig.fromJson(resp) ?? autoAccept;
    supportsAutoAccept = true;
    _setAutoAccept(updated);
    return updated;
  }

  void _setStatus(ConnStatus s) {
    if (status == s) return;
    if (s != ConnStatus.online) {
      _refreshId++;
      inbox = const [];
      inboxUnavailable = false;
    }
    status = s;
    if (!_disposed) notifyListeners();
  }

  Future<dynamic> request(String method, [Map<String, dynamic>? params]) {
    final peer = _peer;
    if (peer == null || status != ConnStatus.online) {
      return Future.error(RpcError(RpcError.connectionClosed, '尚未連上 bridge'));
    }
    return peer.request(method, params);
  }

  void notify(String method, [Map<String, dynamic>? params]) {
    if (status == ConnStatus.online) _peer?.notify(method, params);
  }

  /// What the bridge needs to know to decide whether a notification is wanted.
  Map<String, dynamic> _clientState() => {
    'foreground': _foreground,
    'activeSessionId': ?_activeSessionId,
    'notices': true,
    if (supportsInbox) 'inbox': true,
    if (supportsMemory) 'memory': true,
  };

  /// [activeSessionId] is the chat on screen, or null when none is.
  void setForeground(bool value, {String? activeSessionId}) {
    _foreground = value;
    _activeSessionId = activeSessionId;
    notify('_codeaw/client/state', _clientState());
    if (value && status == ConnStatus.offline) reconnectNow();
  }

  /// Drops the socket as if the network went away (tests).
  @visibleForTesting
  Future<void> debugDropConnection() async => _ws?.sink.close();

  AgentInfo? agent(String id) {
    for (final a in agents) {
      if (a.id == id) return a;
    }
    return null;
  }

  /// Transcribes a user-supplied audio recording through the bridge's companion endpoint.
  Future<({String text, String model})> transcribeCompanionAudio(
    Uint8List bytes,
    String filename, {
    String? mimeType,
  }) async {
    final response = await upload_transport.uploadBytes(
      httpUri('/api/companion/transcribe', {'filename': filename}),
      {...authHeaders, 'Content-Type': mimeType ?? 'application/octet-stream'},
      bytes,
    );
    Map<String, dynamic> decoded;
    try {
      decoded = (jsonDecode(response.body) as Map).cast<String, dynamic>();
    } catch (_) {
      throw Exception('語音轉錄回應格式無效（HTTP ${response.statusCode}）');
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw Exception(decoded['error']?.toString() ?? '語音轉錄失敗（HTTP ${response.statusCode}）');
    }
    return (
      text: decoded['text'] as String? ?? '',
      model: decoded['model'] as String? ?? '',
    );
  }

  /// Authenticated URL for bridge-hosted bytes (blobs, raw files).
  Uri httpUri(String path, [Map<String, String>? query]) => host.httpUri(
    _verified?.wsUrl ?? activeUrl ?? host.urls.first,
    path,
    {...?query, if (kIsWeb && _verified != null) 'token': host.token},
  );

  Map<String, String> get authHeaders {
    if (_verified == null && (!secureBridgeUrl(activeUrl ?? host.urls.first) || host.bridgeId != null)) return {};
    return {
      'Authorization': 'Bearer ${host.token}',
      'X-Codeaw-Local-Pin': ?_verified?.pin,
    };
  }

  Future<DownloadedFile> downloadFile(
    String path, {
    required String name,
    DownloadProgress? onProgress,
    CancelToken? cancel,
  }) => file_download.fetchDownload(
    httpUri('/api/fs/raw', {
      'path': path,
      'download': '1',
      if (kIsWeb) 'inline': '1',
    }),
    authHeaders,
    name: name,
    onProgress: onProgress,
    cancel: cancel,
  );

  Future<DownloadedFile> downloadArchive(
    String path,
    List<String> paths, {
    required String name,
    DownloadProgress? onProgress,
    CancelToken? cancel,
  }) => file_download.fetchDownload(
    httpUri('/api/fs/archive', {if (kIsWeb) 'inline': '1'}),
    authHeaders,
    name: name,
    body: jsonEncode({'path': path, 'paths': paths}),
    onProgress: onProgress,
    cancel: cancel,
  );

  Future<Map<String, dynamic>> uploadFile(
    String sessionId,
    String name,
    Uint8List bytes, {
    UploadProgressCallback? onProgress,
  }) async {
    if (authHeaders.isEmpty) throw const UploadException('尚未驗證 Bridge');
    if (bytes.length > maxUploadBytes) {
      throw const FormatException('檔案上限為 $uploadLimitLabel');
    }
    final response = await upload_transport.uploadBytes(
      httpUri('/api/uploads', {'sessionId': sessionId, 'name': name}),
      {...authHeaders, 'Content-Type': 'application/octet-stream'},
      bytes,
      onProgress: onProgress,
    );
    return _uploadedBlock(response);
  }

  Future<Map<String, dynamic>> uploadPickedFile(
    String sessionId,
    XFile file, {
    UploadProgressCallback? onProgress,
  }) async {
    if (authHeaders.isEmpty) throw const UploadException('尚未驗證 Bridge');
    final length = await file.length();
    if (length > maxUploadBytes) {
      throw const FormatException('檔案上限為 $uploadLimitLabel');
    }
    final response = await upload_transport.uploadFile(
      httpUri('/api/uploads', {'sessionId': sessionId, 'name': file.name}),
      {...authHeaders, 'Content-Type': 'application/octet-stream'},
      file,
      length,
      onProgress: onProgress,
    );
    return _uploadedBlock(response);
  }

  Map<String, dynamic> _uploadedBlock(http.Response response) {
    final result =
        jsonDecode(utf8.decode(response.bodyBytes)) as Map<String, dynamic>;
    if (response.statusCode != 201) {
      throw FormatException('${result['error'] ?? '檔案上傳失敗'}');
    }
    return Map<String, dynamic>.from(result['block'] as Map);
  }

  /// Stores a file on the bridge's computer for the agent to read.
  Future<UploadedFile> upload(
    String name,
    Uint8List bytes, {
    String? mimeType,
  }) async {
    if (!isOnline || authHeaders.isEmpty) throw const UploadException('尚未連上 bridge');
    if (bytes.length > maxUploadBytes) {
      throw const UploadException('檔案上限為 $uploadLimitLabel');
    }
    final http.Response response;
    try {
      response = await upload_transport.uploadBytes(
        httpUri('/api/uploads', {'name': name}),
        {
          ...authHeaders,
          'Content-Type': mimeType ?? 'application/octet-stream',
        },
        bytes,
      );
    } catch (_) {
      throw const UploadException('連線中斷，請再試一次');
    }
    Object? body;
    try {
      body = jsonDecode(utf8.decode(response.bodyBytes));
    } catch (_) {}
    if (response.statusCode == 200 && body is Map<String, dynamic>) {
      return UploadedFile.fromJson(body);
    }
    // Bridges from before uploads answer the route with 404.
    if (response.statusCode == 404) {
      throw const UploadException('電腦上的 bridge 版本較舊，請更新後再上傳檔案');
    }
    if (response.statusCode == 413) {
      throw const UploadException('檔案上限為 $uploadLimitLabel');
    }
    throw UploadException(
      body is Map && body['error'] is String
          ? body['error'] as String
          : 'HTTP ${response.statusCode}',
    );
  }

  @override
  void dispose() {
    _disposed = true;
    _transport.close();
    _running = false;
    reconnectNow();
    _peer?.close();
    unawaited(_ws?.sink.close());
    _messages.close();
    _memoryChanges.close();
    _activity.close();
    _connected.close();
    _terminalEvents.close();
    super.dispose();
  }
}
