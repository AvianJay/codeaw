import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/secure_transport.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

final expected = 'b_${'a' * 32}';
HostConfig device(String url) => HostConfig(
  urls: [url],
  name: 'fixture',
  bridgeId: expected,
  token: 'fixture-credential',
  deviceId: 'd_fixture',
  deviceName: 'test',
);

Map<String, dynamic> proof(
  String nonce, {
  String? identity,
  int port = 1,
  bool https = false,
}) {
  final id = identity ?? expected;
  final pin = 'b' * 64;
  final value = https
      ? 'origin:d_fixture:$nonce:$id'
      : 'server:d_fixture:$nonce:$id:$port:$pin';
  final key = sha256.convert(utf8.encode('fixture-credential')).bytes;
  return {
    'bridgeId': id,
    'port': port,
    'pin': pin,
    'mac': Hmac(
      sha256,
      key,
    ).convert(utf8.encode('codeaw.tls.v1:$value')).toString(),
  };
}

void main() {
  for (final url in [
    'ws://100.70.1.2:7860/acp',
    'ws://wrong.tail.ts.net/acp',
    'wss://proxy.example/acp',
  ]) {
    test(
      '$url cannot receive device or SSH credentials on invalid proof, redirect, or wrong identity',
      () async {
        final host = device(url);
        final requests = <http.Request>[];
        final transport = MockClient((r) async {
          requests.add(r);
          final nonce = r.headers['X-Codeaw-Nonce']!;
          switch (requests.length) {
            case 1:
              throw const SocketException('VPN disconnected');
            case 2:
              return http.Response(
                '',
                307,
                headers: {'location': 'http://interceptor/'},
              );
            case 3:
              return http.Response(
                jsonEncode(
                  proof(
                    nonce,
                    identity: 'b_${'c' * 32}',
                    https: url.startsWith('wss'),
                  ),
                ),
                200,
              );
            case 4:
              return http.Response(
                jsonEncode(proof('stale', https: url.startsWith('wss'))),
                200,
              );
            default:
              return http.Response('{}', 200);
          }
        });
        for (var i = 0; i < 5; i++) {
          final ssh = http.Request(
            'POST',
            host.httpUri(url, '/api/subbridges/ssh'),
          )..body = jsonEncode({'password': 'fixture-ssh'});
          await expectLater(
            bridgeRequest(host, url, ssh, transport),
            throwsA(anything),
          );
        }
        expect(requests, hasLength(5));
        for (final r in requests) {
          expect(r.url.path, '/api/device/tls');
          expect(r.headers.containsKey('Authorization'), isFalse);
          expect(r.bodyBytes, isEmpty);
          expect(r.followRedirects, isFalse);
          expect(r.url.hasQuery, isFalse);
          expect(r.headers.toString().contains(host.token), isFalse);
        }
      },
    );
  }

  test(
    'a malicious listener cannot obtain bearer via WebSocket, even with a valid relayed proof',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final url = 'ws://127.0.0.1:${server.port}/acp';
      final challenge = Completer<void>();
      var leaked = false;
      server.listen((request) async {
        if (request.headers.value('Authorization') != null ||
            request.uri.path != '/api/device/tls') {
          leaked = true;
        }
        final nonce = request.headers.value('X-Codeaw-Nonce');
        if (nonce != null) {
          request.response.write(jsonEncode(proof(nonce, port: server.port)));
        }
        await request.response.close();
        if (!challenge.isCompleted) challenge.complete();
      });
      final client = BridgeClient(device(url))..start();
      try {
        await challenge.future.timeout(const Duration(seconds: 5));
        await Future<void>.delayed(const Duration(milliseconds: 500));
        expect(client.isOnline, isFalse);
        expect(leaked, isFalse);
      } finally {
        client.dispose();
        await server.close(force: true);
      }
    },
  );

  test(
    'short pairing codes cannot bootstrap an unauthenticated network route',
    () async {
      final link = PairingLink(
        ['ws://100.70.1.2:7860/acp'],
        'ABCD1234',
        'test',
      );
      await expectLater(
        pairWithBridge(link, 'phone'),
        throwsA(isA<PairingException>()),
      );
    },
  );
}
