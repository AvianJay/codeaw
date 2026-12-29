import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show TargetPlatform, defaultTargetPlatform, kIsWeb;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

import 'data_saver.dart';
import 'secure_transport.dart';

/// A paired bridge: where to reach it and the device token it issued.
class HostConfig {
  HostConfig({required this.name, required this.urls, required this.token, required this.deviceId, required this.deviceName, this.bridgeId, this.importedFrom});

  final String name;

  /// WebSocket URLs to try in order (Tailscale IP, MagicDNS name, …).
  final List<String> urls;
  final String token;
  final String deviceId;
  final String deviceName;
  final String? bridgeId;

  /// The locally paired bridge which authorized this credential, if any.
  final String? importedFrom;

  Map<String, Object?> toJson() => {
    'name': name, 'urls': urls, 'token': token, 'deviceId': deviceId, 'deviceName': deviceName,
    'bridgeId': ?bridgeId, 'importedFrom': ?importedFrom,
  };

  factory HostConfig.fromJson(Map<String, dynamic> j) => HostConfig(
        name: j['name'] as String? ?? 'bridge',
        urls: (j['urls'] as List? ?? const []).cast<String>(),
        token: j['token'] as String,
        deviceId: j['deviceId'] as String? ?? '',
        deviceName: j['deviceName'] as String? ?? '',
        bridgeId: j['bridgeId'] as String?,
        importedFrom: j['importedFrom'] as String?,
      );

  HostConfig withUrls(List<String> urls, {String? bridgeId}) => HostConfig(
    name: name, urls: urls, token: token, deviceId: deviceId, deviceName: deviceName,
    bridgeId: bridgeId ?? this.bridgeId, importedFrom: importedFrom,
  );

  /// Old clients and bridges can only identify a computer by its endpoints.
  bool sameComputer(HostConfig other) {
    if (bridgeId != null && other.bridgeId != null) return bridgeId == other.bridgeId;
    final origins = urls.map((url) => httpBase(url).origin).toSet();
    return other.urls.any((url) => origins.contains(httpBase(url).origin));
  }

  /// `ws://host:port/acp` → `http://host:port`.
  static Uri httpBase(String wsUrl) {
    final u = Uri.parse(wsUrl);
    return Uri(scheme: u.scheme == 'wss' || u.scheme == 'https' ? 'https' : 'http', host: u.host, port: u.hasPort ? u.port : null);
  }

  Uri httpUri(String wsUrl, String path, [Map<String, String>? query]) => httpBase(wsUrl).replace(path: path, queryParameters: query);
}

/// Accept browser URLs as well as the native app's ws/wss URLs.
String bridgeWebSocketUrl(String input, {bool secure = false}) {
  final text = input.trim();
  final uri = Uri.tryParse(text.contains('://') ? text : '${secure ? 'wss' : 'ws'}://$text');
  if (uri == null || !const ['http', 'https', 'ws', 'wss'].contains(uri.scheme) || uri.host.isEmpty || uri.userInfo.isNotEmpty) {
    throw PairingException('請輸入有效的 bridge 網址（http、https、ws 或 wss）');
  }
  return Uri(scheme: uri.scheme == 'https' || uri.scheme == 'wss' ? 'wss' : 'ws', host: uri.host, port: uri.hasPort ? uri.port : null, path: '/acp').toString();
}

/// All saved pairings and the computer selected for the next app launch.
class HostLibrary {
  HostLibrary({List<HostConfig> hosts = const [], this.activeIndex = 0, Set<String> hidden = const {}})
    : hosts = List.unmodifiable(hosts), hidden = Set.unmodifiable(hidden);

  final List<HostConfig> hosts;
  final int activeIndex;
  /// Explicitly forgotten hosts must not be re-added by the next refresh.
  final Set<String> hidden;

  HostConfig? get activeHost => hosts.isEmpty
      ? null
      : hosts[activeIndex >= 0 && activeIndex < hosts.length ? activeIndex : 0];

  Map<String, Object?> toJson() => {
    'hosts': hosts.map((host) => host.toJson()).toList(),
    'activeIndex': activeIndex,
    if (hidden.isNotEmpty) 'hidden': hidden.toList(),
  };

  factory HostLibrary.fromJson(Map<String, dynamic> json) {
    // Keep existing single-computer pairings when upgrading the app.
    if (!json.containsKey('hosts')) {
      return HostLibrary(hosts: [HostConfig.fromJson(json)]);
    }
    return HostLibrary(
      hosts: (json['hosts'] as List)
          .map((host) => HostConfig.fromJson(host as Map<String, dynamic>))
          .toList(),
      activeIndex: json['activeIndex'] as int? ?? 0,
      hidden: (json['hidden'] as List? ?? const []).whereType<String>().toSet(),
    );
  }

  HostLibrary select(HostConfig host) {
    final prior = hosts.where(host.sameComputer).firstOrNull;
    final replacing = prior != null && prior.token != host.token && prior.bridgeId != null;
    final next = [
      for (final item in hosts)
        if (!replacing || item.importedFrom != prior.bridgeId)
          if (identical(item, prior)) host else item,
      if (prior == null) host,
    ];
    return HostLibrary(hosts: next, activeIndex: next.indexOf(host), hidden: {...hidden}..remove(host.bridgeId));
  }

  HostLibrary forgetCurrent() {
    final current = activeHost;
    if (current == null) return this;
    return HostLibrary(
      hosts: [
        for (final item in hosts)
          if (item != current && (current.bridgeId == null || item.importedFrom != current.bridgeId)) item,
      ],
      hidden: {...hidden, ?current.bridgeId},
    );
  }

  /// A refresh may update only the grants owned by this source. An unreachable
  /// peer remains authorized even though it could not issue a fresh grant.
  HostLibrary reconcile(String source, Set<String> authorized, Map<String, HostConfig> grants) {
    if (activeHost?.bridgeId != source || activeHost?.importedFrom != null) return this;
    bool allowed(String? id) => id != null && id != source && authorized.contains(id) && !hidden.contains(id);
    final accepted = {
      for (final entry in grants.entries)
        if (allowed(entry.key) && entry.value.bridgeId == entry.key && entry.value.importedFrom == source)
          entry.key: entry.value,
    };
    final next = <HostConfig>[];
    for (final host in hosts) {
      if (host.importedFrom != source) {
        next.add(host);
      } else if (allowed(host.bridgeId)) {
        next.add(accepted[host.bridgeId] ?? host);
      }
    }
    for (final grant in accepted.values) {
      if (!next.any(grant.sameComputer)) next.add(grant);
    }
    return HostLibrary(hosts: next, activeIndex: next.indexOf(activeHost!), hidden: hidden);
  }
}

class HostStore {
  // A locked/unavailable desktop keyring must not strand the startup screen.
  // Pairing credentials are still saved only through the secure store.
  Future<String?> _preference(String key) async {
    try {
      return await _storage.read(key: key);
    } catch (_) {
      return null;
    }
  }

  Future<String?> loadExecutionView(bool companion) => _storage.read(key: 'codeaw.view.${companion ? 'companion' : 'agent'}');
  Future<void> saveExecutionView(bool companion, String mode) => _storage.write(key: 'codeaw.view.${companion ? 'companion' : 'agent'}', value: mode);
  Future<String?> loadAppearance() => _preference('codeaw.appearance');
  Future<void> saveAppearance(String mode) => _storage.write(key: 'codeaw.appearance', value: mode);
  Future<DataSaverMode> loadDataSaver() async => DataSaverMode.fromStored(await _preference('codeaw.dataSaver'));
  Future<void> saveDataSaver(DataSaverMode mode) => _storage.write(key: 'codeaw.dataSaver', value: mode.stored);
  String _desktopKey(HostConfig host) => 'codeaw.desktop.${host.deviceId}';
  Future<Map<String, dynamic>?> loadDesktopPreferences(HostConfig host) async {
    try { final raw = await _storage.read(key: _desktopKey(host)); return raw == null ? null : jsonDecode(raw) as Map<String, dynamic>; } catch (_) { return null; }
  }
  Future<void> saveDesktopPreferences(HostConfig host, Map<String, dynamic> value) => _storage.write(key: _desktopKey(host), value: jsonEncode(value));
  Future<bool> loadEditReplace() async => await _preference('codeaw.editReplace') == 'true';
  Future<void> saveEditReplace(bool replace) => _storage.write(key: 'codeaw.editReplace', value: '$replace');
  static const _key = 'codeaw.host';
  // The ad-hoc signed macOS bundle uses the login keychain, without an
  // App Store provisioning profile or shared keychain group.
  final _storage = const FlutterSecureStorage(mOptions: MacOsOptions(usesDataProtectionKeychain: false));
  Future<void> _pendingWrite = Future.value();

  Future<HostLibrary> load() async {
    try {
      // A connection may have just installed or revoked a grant. Never
      // restore a pre-refresh snapshot while its replacement is in flight.
      await _pendingWrite;
      final raw = await _storage.read(key: _key);
      if (raw == null) return HostLibrary();
      return HostLibrary.fromJson(jsonDecode(raw) as Map<String, dynamic>);
    } catch (_) {
      return HostLibrary();
    }
  }

  Future<void> save(HostLibrary library) {
    final value = jsonEncode(library.toJson());
    final write = _pendingWrite.then(
      (_) => _storage.write(key: _key, value: value),
    );
    // URL preferences and user selections must reach storage in the same order.
    _pendingWrite = write.catchError((Object _) {});
    return write;
  }
}

/// Contents of a `codeaw://pair?u=…&u=…&c=…&n=…` link (the QR code printed by the bridge).
class PairingLink {
  PairingLink(this.urls, this.code, this.hostName, {this.openSession, this.bootstrap});
  final List<String> urls;
  final String code;
  final String? hostName;
  final String? openSession;
  final String? bootstrap;

  /// A desktop runner passes the local tray's launch message, not OS argv.
  static PairingLink? fromDesktopArgs(List<String> args) {
    if (args.length != 1) return null;
    final uri = Uri.tryParse(args.single);
    if (uri == null || uri.scheme != 'http' || uri.userInfo.isNotEmpty ||
        !const ['127.0.0.1', '::1', 'localhost'].contains(uri.host) ||
        !uri.hasPort || uri.port < 1 || uri.port > 65535 || uri.path != '/') {
      return null;
    }
    final link = fromBrowserUri(uri);
    if (link == null) return null;
    return PairingLink(link.urls, link.code, link.hostName, openSession: uri.queryParameters['session']);
  }

  /// Browser launches use the serving bridge's origin, never a URL from the query.
  static PairingLink? fromBrowserUri(Uri uri) {
    if (!const ['http', 'https'].contains(uri.scheme) || uri.host.isEmpty) return null;
    final route = uri.fragment.startsWith('/') ? Uri.tryParse(uri.fragment) : null;
    final params = uri.queryParameters.containsKey('pair')
        ? uri.queryParameters
        : route?.queryParameters;
    if (params == null || !params.containsKey('pair')) return null;
    final code = params['c']?.trim();
    if (code == null || code.isEmpty) return null;
    return PairingLink([bridgeWebSocketUrl(uri.origin)], code, params['n']);
  }

  static PairingLink? parse(String text) {
    final uri = Uri.tryParse(text.trim());
    if (uri == null || uri.scheme != 'codeaw' || uri.host != 'pair') return null;
    final urls = uri.queryParametersAll['u'] ?? const [];
    final code = uri.queryParameters['c'];
    if (urls.isEmpty || code == null) return null;
    return PairingLink(urls, code, uri.queryParameters['n'], bootstrap: uri.queryParameters['k']);
  }
}

class PairingException implements Exception {
  PairingException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// Exchanges a one-time code, or reuses a verified pairing when reopening the desktop app.
Future<HostConfig> pairWithBridge(PairingLink link, String deviceName, {HostConfig? existingHost}) async {
  final errors = <String>[];
  final client = http.Client();
  try {
    for (final url in link.urls) {
      final uri = HostConfig.httpBase(url).replace(path: '/api/pair');
      try {
        if (existingHost != null && existingHost.importedFrom == null &&
            existingHost.urls.any((saved) => HostConfig.httpBase(saved).origin == uri.origin)) {
          try {
            final check = await bridgeRequest(existingHost, url, http.Request('GET', uri.replace(path: '/api/device')), client)
                .timeout(const Duration(seconds: 4));
            if (check.statusCode == 200) {
              return existingHost.withUrls([url, ...existingHost.urls.where((saved) => saved != url)]);
            }
          } catch (_) {
            // An unavailable or revoked saved pairing falls back to the new code.
          }
        }
        if (!secureBridgeUrl(url) && link.bootstrap == null) {
          throw PairingException('請掃描新版 Bridge 的 QR code，或使用 HTTPS 手動配對。');
        }
        final route = link.bootstrap == null || uri.scheme == 'https' ? BridgeRoute(url) :
            await discoverTls(url, client, 'pair', link.bootstrap!);
        final request = http.Request('POST', uri)
          ..headers['Content-Type'] = 'application/json'
          ..bodyBytes = utf8.encode(jsonEncode({'code': link.code, 'deviceName': deviceName}));
        final res = await route.send(request, client)
            .timeout(const Duration(seconds: 8));
        final body = utf8.decode(res.bodyBytes);
        final json = body.isEmpty ? <String, dynamic>{} : jsonDecode(body) as Map<String, dynamic>;
        if (res.statusCode != 200) {
          throw PairingException('${json['error'] ?? 'HTTP ${res.statusCode}'}');
        }
        final bridge = json['bridge'] as Map<String, dynamic>? ?? const {};
        if (route.bridgeId != null && route.bridgeId != bridge['bridgeId']) {
          throw PairingException('Bridge 識別碼不符');
        }
        return HostConfig(
          name: (bridge['name'] as String?) ?? link.hostName ?? uri.host,
          urls: [url, ...link.urls.where((u) => u != url)],
          token: json['token'] as String,
          deviceId: json['deviceId'] as String? ?? '',
          deviceName: deviceName,
          bridgeId: bridge['bridgeId'] as String?,
        );
      } on PairingException {
        rethrow;
      } catch (e) {
        errors.add('無法驗證或連線到 ${uri.host}');
      }
    }
  } finally {
    client.close();
  }
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android &&
      link.urls.isNotEmpty && link.urls.every((url) => Uri.tryParse(url)?.host == '127.0.0.1')) {
    throw PairingException('連不上本機 Bridge。請確認 Termux 中的 codeaw-bridge start 仍在執行，且連接埠正確。');
  }
  throw PairingException('連不上 bridge。請確認手機已連上 Tailscale、電腦上的 bridge 正在執行。\n${errors.join('\n')}');
}
