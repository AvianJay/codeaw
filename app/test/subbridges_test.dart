import 'dart:convert';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/subbridges.dart';
import 'package:codeaw/ui/settings/subbridges_page.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'fixtures/verified_http.dart';

HostConfig _host(String id, {String? importedFrom}) => HostConfig(
  name: id,
  bridgeId: id,
  importedFrom: importedFrom,
  urls: ['wss://$id.example/acp'],
  token: 'test-$id',
  deviceId: 'test-device-$id',
  deviceName: 'test',
);

Map<String, dynamic> _peer(
  String id, {
  bool online = true,
  bool devices = true,
}) => {
  'bridgeId': id,
  'name': id,
  'online': online,
  'urls': ['ws://100.64.3.8:7860/acp', 'ws://unsafe/redirect'],
  'scopes': [if (devices) 'devices', 'delegate'],
  'activeSessions': 2,
  'version': '1.0',
  'cpuPercent': 78,
  'ramUsedBytes': 1073741824,
  'ramTotalBytes': 2147483648,
  'agents': [
    {'id': 'fake', 'name': 'Fake'},
  ],
};

class _Fixture {
  _Fixture({String? importedFrom})
    : source = _host('main', importedFrom: importedFrom) {
    client = BridgeClient(source)..status = ConnStatus.online;
    manager = SubbridgeController(
      client,
      () => library,
      (next) async {
        library = next;
        writes++;
      },
      transport: verifiedHttp((request) async {
        if (request.url.host != 'main.example' ||
            request.headers['Authorization'] != 'Bearer ${source.token}' ||
            request.url.hasQuery) {
          throw StateError('invalid credential transport');
        }
        if (request.method == 'GET') {
          return _json({'bridgeId': 'main', 'canManage': true, 'peers': peers});
        }
        final params = jsonDecode(request.body) as Map<String, dynamic>;
        calls.add(params);
        if (request.url.path == '/api/subbridges/terminal-access') {
          if (grantStatus != 200) {
            return _json({'error': 'denied'}, grantStatus);
          }
          final peer = peers.singleWhere(
            (p) => p['bridgeId'] == params['bridgeId'],
          );
          if (peer['generation'] != params['generation']) {
            return _json({'error': 'changed'}, 409);
          }
          peer['allowAgentTerminal'] = params['enabled'];
          return _json({'enabled': params['enabled']});
        }
        if (request.url.path.endsWith('/ssh')) {
          return _json({
            'fingerprint': 'SHA256:${'a' * 43}',
            'output': 'probe done',
          });
        }
        if (grantStatus != 200) return _json({'error': 'denied'}, grantStatus);
        return _json({'deviceId': 'grant-${params['bridgeId']}'});
      }),
    );
    client.supportsSubbridges = true;
  }

  final HostConfig source;
  late HostLibrary library = HostLibrary(hosts: [source, _host('manual')]);
  late final BridgeClient client;
  late final SubbridgeController manager;
  int grantStatus = 200;
  int writes = 0;
  final calls = <Map<String, dynamic>>[];
  var peers = [_peer('peer')];
  http.Response _json(Object body, [int status = 200]) => http.Response.bytes(
    utf8.encode(jsonEncode(body)),
    status,
    headers: {'Content-Type': 'application/json'},
  );
  void dispose() {
    manager.dispose();
    client.dispose();
  }
}

const _generation = '99525844-d1e1-44bc-86b8-b71efad72d6b';

Map<String, dynamic> _terminalPeer({
  bool inbound = false,
  bool outbound = false,
}) => {
  ..._peer('worker', devices: false),
  'generation': _generation,
  'allowAgentTerminal': inbound,
  'capabilities': ['delegate', if (outbound) 'agentTerminal'],
};

Future<void> _showPeers(WidgetTester tester, _Fixture f) async {
  final app = AppState(HostStore(), openSession: (_) {})
    ..host = f.source
    ..client = f.client
    ..subbridges = f.manager;
  addTearDown(app.dispose);
  tester.view.physicalSize = const Size(360, 780);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    AppScope(
      state: app,
      child: const MaterialApp(home: SubbridgesPage()),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'one-way agent shell access requires confirmation, separately from outbound capability',
    (tester) async {
      final f = _Fixture()..peers = [_terminalPeer(outbound: true)];
      await _showPeers(tester, f);
      final toggle = find.byType(SwitchListTile);
      final outbound = find.text('對方已授權：「main」的代理 → 「worker」的獨立終端機');
      expect(outbound, findsOneWidget);
      expect(find.text('「worker」的代理 → 「main」的獨立終端機'), findsOneWidget);
      expect(tester.widget<SwitchListTile>(toggle).value, isFalse);
      expect(f.calls, isEmpty);
      Future<void> tap(Finder finder) async {
        await tester.ensureVisible(finder);
        await tester.pumpAndSettle();
        await tester.tap(finder);
        await tester.pumpAndSettle();
      }

      await tap(toggle);
      expect(find.byIcon(Icons.warning_amber_rounded), findsOneWidget);
      for (final phrase in [
        '來源：worker',
        '執行：main',
        '完整權限',
        '不受沙箱限制',
        '獨立終端機',
        '來源電腦的使用者確認',
        '機密',
      ]) {
        expect(
          find.descendant(
            of: find.byType(AlertDialog),
            matching: find.textContaining(phrase),
          ),
          findsOneWidget,
        );
      }
      await tap(find.text('取消'));
      expect(f.calls, isEmpty);
      await tap(toggle);
      await tap(find.text('允許代理使用終端機'));
      expect(f.calls.single, {
        'bridgeId': 'worker',
        'generation': _generation,
        'enabled': true,
      });
      expect(tester.widget<SwitchListTile>(toggle).value, isTrue);
      await tap(toggle);
      expect(f.calls, hasLength(1));
      await tap(find.text('撤銷代理終端機權限'));
      expect(f.calls.last, {
        'bridgeId': 'worker',
        'generation': _generation,
        'enabled': false,
      });
      expect(tester.widget<SwitchListTile>(toggle).value, isFalse);
      expect(outbound, findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets('inbound grant does not advertise outbound terminal access', (
    tester,
  ) async {
    final f = _Fixture()..peers = [_terminalPeer(inbound: true)];
    await _showPeers(tester, f);
    expect(
      tester.widget<SwitchListTile>(find.byType(SwitchListTile)).value,
      isTrue,
    );
    expect(find.textContaining('對方已授權'), findsNothing);
    expect(f.calls, isEmpty);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
    'imported devices have no terminal grant control even with a linked peer',
    (tester) async {
      final f = _Fixture(importedFrom: 'issuer')..peers = [_terminalPeer()];
      await _showPeers(tester, f);
      expect(find.byType(SwitchListTile), findsNothing);
      await expectLater(
        f.manager.setAgentTerminalAccess(f.manager.peers.single, enabled: true),
        throwsA(isA<SubbridgeException>()),
      );
      expect(f.calls, isEmpty);
      await tester.pumpWidget(const SizedBox());
    },
  );

  test(
    'legacy, missing flags, wrong scope, relink and unlink all fail closed',
    () async {
      final f = _Fixture()..peers = [_terminalPeer()];
      addTearDown(f.dispose);
      await f.manager.refresh();
      final reviewed = f.manager.peers.single;
      for (final record in [
        _terminalPeer()..['generation'] = 'legacy',
        _terminalPeer()..remove('generation'),
        _terminalPeer()..remove('allowAgentTerminal'),
        _terminalPeer()..['scopes'] = <String>[],
      ]) {
        f.peers = [record];
        await f.manager.refresh();
        await expectLater(
          f.manager.setAgentTerminalAccess(
            f.manager.peers.single,
            enabled: true,
          ),
          throwsA(isA<SubbridgeException>()),
        );
      }
      f.peers = [
        _terminalPeer()
          ..['generation'] = '71da73d3-3646-460f-8058-506931bd9164',
      ];
      await f.manager.refresh();
      await expectLater(
        f.manager.setAgentTerminalAccess(reviewed, enabled: true),
        throwsA(isA<SubbridgeException>()),
      );
      f.peers = [];
      await f.manager.refresh();
      await expectLater(
        f.manager.setAgentTerminalAccess(reviewed, enabled: true),
        throwsA(isA<SubbridgeException>()),
      );
      expect(f.calls, isEmpty);
    },
  );

  test(
    'relink during a confirmation does not grant access to the replacement',
    () async {
      final f = _Fixture()..peers = [_terminalPeer()];
      addTearDown(f.dispose);
      await f.manager.refresh();
      final reviewed = f.manager.peers.single;
      const next = '71da73d3-3646-460f-8058-506931bd9164';
      f.peers.single['generation'] = next;
      await expectLater(
        f.manager.setAgentTerminalAccess(reviewed, enabled: true),
        throwsA(
          isA<SubbridgeException>().having((e) => e.status, 'status', 409),
        ),
      );
      expect(f.calls.single['generation'], _generation);
      expect(f.manager.peers.single.generation, next);
      expect(f.manager.peers.single.allowAgentTerminal, isFalse);
    },
  );

  test('only TLS and loopback are directly usable, never an assumed VPN', () {
    for (final url in [
      'https://host',
      'wss://host:1234/acp',
      'ws://localhost:8080',
      'http://[::1]/',
    ]) {
      expect(secureBridgeUrl(url), isTrue, reason: url);
    }
    for (final url in [
      'ws://100.64.0.1/acp',
      'ws://100.127.255.255/',
      'ws://office.tailnet.ts.net/acp',
      'ws://100.63.255.1',
      'http://100.128.0.1',
      'ws://100.064.0.1',
      'ws://100.64.0.300',
      'ws://office.ts.net.example',
      'http://local',
      'wss://host/acp?unsafe=true',
      'wss://user@other',
      'wss://host/redirect',
    ]) {
      expect(secureBridgeUrl(url), isFalse, reason: url);
    }
  });

  test(
    'grant for each eligible peer, no duplicated writes or credentials',
    () async {
      final f = _Fixture()
        ..peers = [
          _peer('worker'),
          _peer('manual'),
          _peer('other'),
          _peer('limited', devices: false),
          _peer('offline', online: false),
        ];
      addTearDown(f.dispose);
      await f.manager.refresh();
      expect(f.manager.error, isNull);
      expect(f.calls.map((c) => c['bridgeId']), ['worker', 'other']);
      expect(f.library.activeHost, same(f.source));
      expect(f.library.hosts[1].importedFrom, isNull);
      expect(f.library.hosts.map((h) => h.token).toSet(), hasLength(4));
      for (final grant in f.library.hosts.skip(2)) {
        expect(grant.importedFrom, 'main');
        expect(grant.urls, ['ws://100.64.3.8:7860/acp']);
        expect(
          f.calls,
          contains(
            equals({
              'bridgeId': grant.bridgeId,
              'tokenHash': sha256.convert(utf8.encode(grant.token)).toString(),
            }),
          ),
        );
      }
      await f.manager.refresh();
      expect(f.writes, 1);
    },
  );

  test(
    'partition retains access, 403 and scope removal drop only linked grants',
    () async {
      final f = _Fixture();
      addTearDown(f.dispose);
      await f.manager.refresh();
      final grant = f.library.hosts.last;
      f.peers = [_peer('peer', online: false)];
      await f.manager.refresh();
      expect(f.library.hosts.last, same(grant));
      f.peers = [_peer('peer')];
      f.grantStatus = 503;
      await f.manager.refresh();
      expect(f.library.hosts.last, same(grant));
      f.grantStatus = 403;
      await f.manager.refresh();
      expect(f.library.hosts.map((h) => h.name), ['main', 'manual']);
      f.grantStatus = 200;
      await f.manager.refresh();
      expect(f.library.hosts, hasLength(3));
      f.peers = [_peer('peer', devices: false)];
      await f.manager.refresh();
      expect(f.library.hosts.map((h) => h.name), ['main', 'manual']);
    },
  );

  test(
    'forget survives refresh and relaunch; manual pairings survive unlink',
    () async {
      final f = _Fixture();
      addTearDown(f.dispose);
      await f.manager.refresh();
      final forgotten = f.library.select(f.library.hosts.last).forgetCurrent();
      f.library = HostLibrary.fromJson(forgotten.toJson());
      await f.manager.refresh();
      expect(f.calls, hasLength(1));
      expect(f.library.hosts, hasLength(2));
      await f.manager.restore('peer');
      expect(f.library.hosts.last.importedFrom, 'main');
      expect(f.library.forgetCurrent().hosts.single.name, 'manual');
      f.library = f.library.select(_host('peer')).select(f.library.activeHost!);
      f.peers = [];
      await f.manager.refresh();
      expect(f.library.hosts.last.importedFrom, isNull);
      expect(f.library.hosts.last.bridgeId, 'peer');
    },
  );

  testWidgets(
    'phone shows health and gates SSH credentials on verified host key',
    (tester) async {
      final f = _Fixture();
      await _showPeers(tester, f);
      expect(find.text('Agents：Fake'), findsOneWidget);
      expect(find.textContaining('CPU 78%'), findsOneWidget);
      expect(find.textContaining('RAM 1.0/2.0'), findsOneWidget);
      await tester.tap(find.text('透過 SSH 加入 Linux 電腦'));
      await tester.pumpAndSettle();
      final fields = find.byType(TextField);
      await tester.enterText(fields.first, 'worker');
      await tester.enterText(fields.last, 'operator');
      await tester.tap(find.text('取得 SSH 主機指紋'));
      await tester.pumpAndSettle();
      expect(f.calls.last, {
        'action': 'fingerprint',
        'host': 'worker',
        'port': 22,
        'username': 'operator',
      });
      expect(fields, findsNothing);
      await tester.tap(find.byType(CheckboxListTile));
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(fields).obscureText, isTrue);
      await tester.enterText(fields, 'fixture');
      final submit = find.text('執行：檢查系統與現有安裝');
      await tester.ensureVisible(submit);
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(f.calls.last['action'], 'probe');
      expect(f.calls.last['fingerprint'], 'SHA256:${'a' * 43}');
      expect(tester.widget<TextField>(fields).controller!.text, isEmpty);
      expect(find.text('probe done'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
