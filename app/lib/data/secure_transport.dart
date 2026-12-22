import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'host.dart';
import 'tls_web.dart' if (dart.library.io) 'tls_io.dart' as tls;

bool _valid(Uri? uri) =>
    uri != null &&
    uri.host.isNotEmpty &&
    uri.userInfo.isEmpty &&
    !uri.hasQuery &&
    !uri.hasFragment &&
    const ['', '/', '/acp'].contains(uri.path) &&
    const ['http', 'https', 'ws', 'wss'].contains(uri.scheme);

/// A route hint is not proof that the VPN is up. A plaintext network URL
/// can only be used to negotiate a pinned TLS endpoint, never as that endpoint.
bool secureBridgeUrl(String url) {
  final uri = Uri.tryParse(url);
  if (!_valid(uri)) return false;
  return const ['wss', 'https'].contains(uri!.scheme) ||
      const ['127.0.0.1', '::1', 'localhost'].contains(uri.host);
}

bool bridgeTransportCandidate(String url) =>
    secureBridgeUrl(url) || (!kIsWeb && _valid(Uri.tryParse(url)));

class BridgeRoute {
  const BridgeRoute(this.wsUrl, {this.pin, this.bridgeId});
  final String wsUrl;
  final String? pin, bridgeId;

  Uri get origin => HostConfig.httpBase(wsUrl);

  /// Rebuild the request on the authenticated origin. A proof is never an
  /// authorization to follow a redirect, change hostname or use plaintext.
  Future<http.Response> send(
    http.Request input,
    http.Client client, {
    String? token,
  }) async {
    final request =
        http.Request(
            input.method,
            origin.replace(
              path: input.url.path,
              query: input.url.hasQuery ? input.url.query : null,
            ),
          )
          ..followRedirects = false
          ..headers.addAll(input.headers)
          ..bodyBytes = input.bodyBytes;
    if (token != null) request.headers['Authorization'] = 'Bearer $token';
    final pinned = pin == null ? null : tls.pinnedClient(pin!);
    try {
      return await (pinned ?? client)
          .send(request)
          .then(http.Response.fromStream);
    } finally {
      pinned?.close();
    }
  }
}

Future<BridgeRoute> verifyRoute(
  HostConfig host,
  String url,
  http.Client client,
) async {
  if (!bridgeTransportCandidate(url) || !host.urls.contains(url)) {
    throw StateError('Unrecognized Bridge destination');
  }
  final base = HostConfig.httpBase(url);
  if (kIsWeb && base.origin != Uri.base.origin) {
    throw StateError('Cross-origin Bridge');
  }
  // PKI validates HTTPS/WSS. Preserve old standalone loopback configurations
  // and same-origin web sessions without relaxing native network checks.
  if (secureBridgeUrl(url) &&
      host.bridgeId == null &&
      host.importedFrom == null) {
    return BridgeRoute(url);
  }
  return discoverTls(
    url,
    client,
    host.deviceId,
    host.token,
    expected: host.bridgeId,
  );
}

Future<BridgeRoute> discoverTls(
  String url,
  http.Client client,
  String id,
  String secret, {
  String? expected,
}) async {
  if (id.isEmpty || secret.isEmpty || !bridgeTransportCandidate(url)) {
    throw StateError('Authenticated TLS required');
  }
  final rng = Random.secure();
  final nonce = List.generate(
    32,
    (_) => rng.nextInt(256).toRadixString(16).padLeft(2, '0'),
  ).join();
  final key = sha256.convert(utf8.encode(secret)).bytes;
  String mac(String value) =>
      Hmac(sha256, key).convert(utf8.encode('codeaw.tls.v1:$value')).toString();
  final base = HostConfig.httpBase(url);
  final useOrigin =
      base.scheme == 'https' ||
      (kIsWeb && base.origin == Uri.base.origin && secureBridgeUrl(url));
  if (kIsWeb && !useOrigin) throw StateError('Use same-origin HTTPS');
  final request = http.Request('POST', base.replace(path: '/api/device/tls'))
    ..followRedirects = false
    ..headers.addAll({
      'X-Codeaw-Id': id,
      'X-Codeaw-Nonce': nonce,
      'X-Codeaw-Proof': mac('client:$id:$nonce'),
      if (useOrigin) 'X-Codeaw-Transport': 'origin',
    });
  final response = await client
      .send(request)
      .timeout(const Duration(seconds: 5));
  if (response.statusCode != 200) {
    await response.stream.listen(null).cancel();
    throw StateError('Bridge verification failed');
  }
  final bytes = <int>[];
  await response.stream.forEach((chunk) {
    if (bytes.length + chunk.length > 2048) {
      throw StateError('Invalid TLS proof');
    }
    bytes.addAll(chunk);
  }).timeout(const Duration(seconds: 5));
  final proof = jsonDecode(utf8.decode(bytes)) as Map;
  final bridgeId = proof['bridgeId'] as String;
  if (expected != null && bridgeId != expected) {
    throw StateError('Wrong Bridge identity');
  }
  if (useOrigin) {
    if (proof['mac'] != mac('origin:$id:$nonce:$bridgeId')) {
      throw StateError('Wrong Bridge identity');
    }
    return BridgeRoute(url, bridgeId: bridgeId);
  }
  final port = proof['port'] as int;
  final pin = proof['pin'] as String;
  if (port < 1 ||
      port > 65535 ||
      !RegExp(r'^b_[a-f0-9]{32}$').hasMatch(bridgeId) ||
      !RegExp(r'^[a-f0-9]{64}$').hasMatch(pin) ||
      mac('server:$id:$nonce:$bridgeId:$port:$pin') != proof['mac']) {
    throw StateError('Wrong Bridge identity');
  }
  return BridgeRoute(
    Uri(
      scheme: 'wss',
      host: Uri.parse(url).host,
      port: port,
      path: '/acp',
    ).toString(),
    pin: pin,
    bridgeId: bridgeId,
  );
}

Future<http.Response> bridgeRequest(
  HostConfig host,
  String wsUrl,
  http.Request request,
  http.Client httpClient,
) async {
  if (request.url.origin != HostConfig.httpBase(wsUrl).origin) {
    throw StateError('Wrong Bridge origin');
  }
  final route = await verifyRoute(host, wsUrl, httpClient);
  return route.send(request, httpClient, token: host.token);
}
