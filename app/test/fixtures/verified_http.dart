import 'dart:convert';
import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// Test the actual preflight on a mock PKI origin. Test hosts use
/// `<bridgeId>.example` and a distinct `test-<bridgeId>` credential.
MockClient verifiedHttp(Future<http.Response> Function(http.Request) respond) =>
    MockClient((request) async {
      if (request.url.path != '/api/device/tls') return respond(request);
      final name = request.url.host.split('.').first;
      final id = request.headers['x-codeaw-id'];
      final nonce = request.headers['x-codeaw-nonce'];
      final key = sha256.convert(utf8.encode('test-$name')).bytes;
      final mac = Hmac(
        sha256,
        key,
      ).convert(utf8.encode('codeaw.tls.v1:origin:$id:$nonce:$name'));
      return http.Response(
        jsonEncode({'bridgeId': name, 'mac': mac.toString()}),
        200,
      );
    });
