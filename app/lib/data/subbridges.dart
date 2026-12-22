import 'dart:async';
import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'bridge_client.dart';
import 'host.dart';
import 'secure_transport.dart';

export 'secure_transport.dart' show secureBridgeUrl;

class Subbridge {
  Subbridge.fromJson(Map<String, dynamic> json)
    : bridgeId = json['bridgeId'] as String,
      name = json['name'] as String,
      online = json['online'] == true,
      urls = (json['urls'] as List)
          .cast<String>()
          .where(bridgeTransportCandidate)
          .map(bridgeWebSocketUrl)
          .toSet()
          .toList(),
      scopes = (json['scopes'] as List).cast<String>().toSet(),
      supportsPolicies = (json['capabilities'] as List? ?? const []).contains(
        'delegatePolicy',
      ),
      generation = json['generation'] is String
          ? json['generation'] as String
          : null,
      allowAgentTerminal = json['allowAgentTerminal'] is bool
          ? json['allowAgentTerminal'] as bool
          : null,
      outboundAgentTerminal = (json['capabilities'] as List? ?? const [])
          .contains('agentTerminal'),
      agents = [
        for (final agent in (json['agents'] as List? ?? const []))
          (agent['name'] ?? agent['id']) as String,
      ],
      agentIds = [
        for (final agent in (json['agents'] as List? ?? const []))
          agent['id'] as String,
      ],
      version = json['version'] as String?,
      activeSessions = json['activeSessions'] as int?,
      cpuPercent = json['cpuPercent'] as num?,
      ramUsedBytes = json['ramUsedBytes'] as int?,
      ramTotalBytes = json['ramTotalBytes'] as int?,
      ssh = json['ssh'] as Map<String, dynamic>?;

  final String bridgeId, name;
  final bool online, supportsPolicies;
  final String? generation;

  /// Local grant to the peer's agents. Missing on older management APIs.
  final bool? allowAgentTerminal;

  /// The reverse direction, advertised by the peer, never a local grant.
  final bool outboundAgentTerminal;

  static final _uuid = RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    caseSensitive: false,
  );
  bool get supportsTerminalAccess =>
      scopes.contains('delegate') && _uuid.hasMatch(generation ?? '');

  final List<String> urls, agents, agentIds;
  final Set<String> scopes;
  final String? version;
  final int? activeSessions, ramUsedBytes, ramTotalBytes;
  final num? cpuPercent;
  final Map<String, dynamic>? ssh;
}

class SubbridgeException implements Exception {
  SubbridgeException(this.message, [this.status]);
  final String message;
  final int? status;
}

/// Bound to the selected connection. SSH operates over the local bridge only;
/// switching computers uses the same independent BridgeClient as manual pairing.
class SubbridgeController extends ChangeNotifier {
  SubbridgeController(
    this.client,
    this._library,
    this._save, {
    http.Client? transport,
  }) : _http = transport ?? http.Client() {
    _connection = client.connected.listen((_) => _connected());
    if (client.isOnline) _connected();
  }

  final BridgeClient client;
  final HostLibrary Function() _library;
  final Future<void> Function(HostLibrary) _save;
  final http.Client _http;
  late final StreamSubscription<void> _connection;
  Timer? _poll;
  Future<void>? _pending;
  bool _disposed = false;
  int _connectionEpoch = 0;
  bool _foreground = true;
  bool canManage = false;
  bool loading = false;
  String? error;
  List<Subbridge> peers = const [];
  List<Map<String, dynamic>> devices = const [];
  String get _url => client.activeUrl ?? client.host.urls.first;
  bool get secure => bridgeTransportCandidate(_url);

  void _connected() {
    final epoch = ++_connectionEpoch;
    if (!client.supportsSubbridges) return;
    final previous = _pending;
    if (previous == null) {
      unawaited(refresh());
    } else {
      // Do not let a refresh started on a dropped socket replace the
      // post-reconnect membership snapshot or suppress its retry.
      unawaited(
        previous.then((_) async {
          if (!_disposed && epoch == _connectionEpoch) await refresh();
        }),
      );
    }
    _poll ??= Timer.periodic(const Duration(minutes: 1), (_) {
      if (_foreground && client.host.importedFrom == null) unawaited(refresh());
    });
  }

  void foreground(bool value) {
    if (!_foreground && value) unawaited(refresh());
    _foreground = value;
  }

  Future<Map<String, dynamic>> _request(
    String suffix, [
    Map<String, dynamic>? body,
  ]) async {
    if (_disposed ||
        !client.isOnline ||
        !client.supportsSubbridges ||
        !secure) {
      throw SubbridgeException('請透過 Tailscale 或 HTTPS 連線');
    }
    final uri = client.host.httpUri(_url, '/api/subbridges$suffix');
    final request = http.Request(body == null ? 'GET' : 'POST', uri);
    if (body != null) {
      request.headers['Content-Type'] = 'application/json; charset=utf-8';
      request.bodyBytes = utf8.encode(jsonEncode(body));
    }
    try {
      final response = await bridgeRequest(client.host, _url, request, _http)
          .timeout(
            suffix == '/ssh'
                ? const Duration(minutes: 13)
                : const Duration(seconds: 15),
          );
      if (_disposed) throw SubbridgeException('連線已切換');
      final result =
          jsonDecode(utf8.decode(response.bodyBytes)) as Map<String, dynamic>;
      if (response.statusCode != 200) {
        throw SubbridgeException(
          result['error'] as String? ?? 'HTTP ${response.statusCode}',
          response.statusCode,
        );
      }
      return result;
    } on SubbridgeException {
      rethrow;
    } catch (_) {
      // Transport errors can carry request details. Never log credentials.
      throw SubbridgeException('無法確認結果，請檢查網路連線後重新整理');
    }
  }

  Future<Map<String, dynamic>> ssh(Map<String, dynamic> options) {
    if (!canManage) throw SubbridgeException('請連回管理電腦');
    return _request('/ssh', options);
  }

  Future<Map<String, dynamic>> delegationPolicies() async {
    if (!canManage) throw SubbridgeException('請連回管理電腦');
    return _request('/policies');
  }

  Future<void> grantDelegation(Map<String, dynamic> grant) async {
    if (!canManage) throw SubbridgeException('請連回管理電腦');
    await _request('/policies/grant', grant);
  }

  Future<void> revokeDelegation(String id) async {
    if (!canManage) throw SubbridgeException('請連回管理電腦');
    await _request('/policies/revoke', {'id': id});
  }

  Future<void> setAgentTerminalAccess(
    Subbridge peer, {
    required bool enabled,
  }) async {
    if (!canManage || client.host.importedFrom != null) {
      throw SubbridgeException('請使用直接配對的裝置管理終端機授權');
    }
    // A dialog may outlive an unlink or a new enrollment. Bind the write to
    // the exact link the user reviewed, never to a newly discovered peer.
    final current = peers.where((p) => p.bridgeId == peer.bridgeId).firstOrNull;
    if (!peer.supportsTerminalAccess ||
        current == null ||
        !current.supportsTerminalAccess ||
        current.generation != peer.generation ||
        current.allowAgentTerminal == null ||
        current.allowAgentTerminal != peer.allowAgentTerminal) {
      throw SubbridgeException('連結或終端機授權已變更，請重新整理');
    }
    final Map<String, dynamic> result;
    try {
      result = await _request('/terminal-access', {
        'bridgeId': peer.bridgeId,
        'generation': peer.generation,
        'enabled': enabled,
      });
    } finally {
      // Reconcile stale-link rejections and lost replies without resubmitting.
      await _pending;
      await refresh();
    }
    if (result['enabled'] != enabled ||
        !peers.any(
          (p) =>
              p.bridgeId == peer.bridgeId &&
              p.generation == peer.generation &&
              p.allowAgentTerminal == enabled,
        )) {
      throw SubbridgeException('無法確認終端機授權狀態，請重新整理');
    }
  }

  Future<void> forget(String id) async {
    if (!canManage) throw SubbridgeException('請連回管理電腦');
    final result = await _request('/forget', {'bridgeId': id});
    await _pending;
    await refresh();
    if (result['confirmed'] != true) {
      throw SubbridgeException('本機已解除信任，但遠端未確認。請在另一端也解除信任。');
    }
  }

  Future<void> revoke(String deviceId) async {
    if (!canManage || client.host.deviceId == deviceId) {
      throw SubbridgeException('無法撤銷這台裝置');
    }
    await _request('/revoke', {'deviceId': deviceId});
    await _pending;
    await refresh();
  }

  bool hidden(String id) => _library().hidden.contains(id);

  Future<void> restore(String id) async {
    await _pending;
    if (_disposed) return;
    final library = _library();
    if (library.hidden.contains(id)) {
      await _save(
        HostLibrary(
          hosts: library.hosts,
          activeIndex: library.activeIndex,
          hidden: {...library.hidden}..remove(id),
        ),
      );
    }
    await refresh();
  }

  Future<void> refresh() =>
      _pending ??= _refresh().whenComplete(() => _pending = null);

  Future<void> _refresh() async {
    if (_disposed ||
        !client.isOnline ||
        !client.supportsSubbridges ||
        !secure) {
      return;
    }
    final epoch = _connectionEpoch;
    loading = true;
    error = null;
    notifyListeners();
    try {
      final response = await _request('');
      if (epoch != _connectionEpoch || !client.isOnline) return;
      final source = client.host.bridgeId!;
      if (response['bridgeId'] != source) {
        throw SubbridgeException('Bridge 識別碼不符');
      }
      canManage =
          response['canManage'] == true && client.host.importedFrom == null;
      devices = (response['devices'] as List? ?? const [])
          .cast<Map<String, dynamic>>();
      peers = (response['peers'] as List)
          .cast<Map<String, dynamic>>()
          .map(Subbridge.fromJson)
          .toList();
      // The web app pairs only with its serving origin. Never sidestep
      // that policy with a cross-origin socket carrying a token in its URL.
      if (canManage && !kIsWeb) await _syncDevices(source, epoch);
    } catch (e) {
      error = e is SubbridgeException ? e.message : '無法同步電腦，請重試';
    } finally {
      loading = false;
      if (!_disposed) notifyListeners();
    }
  }

  Future<void> _syncDevices(String source, int epoch) async {
    final authorized = <String>{};
    final grants = <String, HostConfig>{};
    for (final peer in peers) {
      if (_disposed || !client.isOnline || epoch != _connectionEpoch) return;
      final id = peer.bridgeId;
      if (id.isEmpty || id == source || !peer.scopes.contains('devices')) {
        continue;
      }
      authorized.add(id);
      if (!peer.online || peer.urls.isEmpty || _library().hidden.contains(id)) {
        continue;
      }
      final prior = _library().hosts.where((h) => h.bridgeId == id).firstOrNull;
      if (prior != null && prior.importedFrom != source) continue;
      // The executing bridge only receives a verifier, never the bearer.
      final token = Hmac(
        sha256,
        utf8.encode(client.host.token),
      ).convert(utf8.encode('codeaw-subbridge-v1:$id')).toString();
      try {
        final result = await _request('/grant', {
          'bridgeId': id,
          'tokenHash': sha256.convert(utf8.encode(token)).toString(),
        });
        final deviceId = result['deviceId'] as String;
        if (deviceId.isEmpty) throw SubbridgeException('裝置授權失敗');
        final urls = [
          ...?prior?.urls.where(peer.urls.contains),
          ...peer.urls.where((url) => !(prior?.urls.contains(url) ?? false)),
        ];
        if (prior?.deviceId == deviceId &&
            prior?.token == token &&
            prior?.name == peer.name &&
            listEquals(prior?.urls, urls)) {
          continue;
        }
        grants[id] = HostConfig(
          bridgeId: id,
          importedFrom: source,
          name: peer.name,
          urls: urls,
          token: token,
          deviceId: deviceId,
          deviceName: client.host.deviceName,
        );
      } on SubbridgeException catch (e) {
        if (e.status == 403) authorized.remove(id);
        error = '${peer.name}：${e.message}';
      }
    }
    if (_disposed || !client.isOnline || epoch != _connectionEpoch) return;
    final current = _library();
    final next = current.reconcile(source, authorized, grants);
    if (!listEquals(current.hosts, next.hosts)) await _save(next);
  }

  @override
  void dispose() {
    _disposed = true;
    _poll?.cancel();
    _connection.cancel();
    _http.close();
    super.dispose();
  }
}
