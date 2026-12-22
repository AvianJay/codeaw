import 'dart:async';
import 'dart:convert';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/inbox.dart';
import 'package:codeaw/data/subbridges.dart';
import 'package:codeaw/ui/sessions/all_bridges.dart';
import 'package:codeaw/ui/settings/delegation_policies.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'fixtures/verified_http.dart';

HostConfig _host(String id) => HostConfig(
  name: id,
  bridgeId: id,
  deviceId: 'fixture-$id',
  deviceName: 'phone',
  urls: ['wss://$id.example/acp'],
  token: 'test-$id',
);

http.Response _json(Map<String, dynamic> body) => http.Response.bytes(
  utf8.encode(jsonEncode(body)),
  200,
  headers: {'Content-Type': 'application/json'},
);

http.Response _snapshot(String bridgeId) => _json({
  'bridgeId': bridgeId,
  'unavailable': [],
  'pending': [
    {'requestId': 'pr1', 'kind': 'permission', 'sessionId': 'agent:one'},
  ],
  'conversations': [
    {
      'sessionId': 'agent:one',
      'title': 'Chat',
      'state': 'running',
      'agentId': 'agent',
    },
  ],
  'tasks': [
    {'id': 'task1', 'title': 'Build', 'state': 'active'},
  ],
  'terminals': [
    {'terminalId': 'term1', 'shell': 'bash', 'project': 'repo'},
  ],
});

class _App extends AppState {
  _App() : super(HostStore(), openSession: (_) {});
  @override
  final List<HostConfig> hosts = [_host('main'), _host('peer')];
  HostConfig? opened;
  @override
  Future<bool> activateInboxHost(HostConfig owner) async {
    opened = owner;
    return true;
  }
}

class _ReconnectClient extends BridgeClient {
  _ReconnectClient(super.host);
  final connections = StreamController<void>.broadcast(sync: true);

  @override
  Stream<void> get connected => connections.stream;

  @override
  void dispose() {
    connections.close();
    super.dispose();
  }
}

void main() {
  test(
    'a reconnect invalidates an in-flight grant and retries discovery',
    () async {
      final client = _ReconnectClient(_host('main'));
      addTearDown(client.dispose);
      final library = HostLibrary(hosts: [client.host]);
      final posted = Completer<void>();
      final reply = Completer<http.Response>();
      final retried = Completer<void>();
      var reads = 0;
      var writes = 0;
      final manager = SubbridgeController(
        client,
        () => library,
        (next) async {
          writes++;
        },
        transport: verifiedHttp((request) async {
          if (request.method == 'POST') {
            posted.complete();
            return reply.future;
          }
          if (++reads == 2) retried.complete();
          return _json({
            'bridgeId': 'main',
            'canManage': true,
            'peers': [
              if (reads == 1)
                {
                  'bridgeId': 'peer',
                  'name': 'worker',
                  'online': true,
                  'scopes': ['devices'],
                  'urls': ['wss://peer.example/acp'],
                },
            ],
          });
        }),
      );
      addTearDown(manager.dispose);
      client
        ..status = ConnStatus.online
        ..supportsSubbridges = true;
      client.connections.add(null);
      await posted.future.timeout(const Duration(seconds: 3));
      client.connections.add(null);
      reply.complete(_json({'deviceId': 'expired'}));
      await retried.future.timeout(const Duration(seconds: 3));
      await manager.refresh();
      expect(writes, 0);
      expect(manager.peers, isEmpty);
    },
  );

  test(
    'inbox scopes each direct request and isolates unavailable or mismatched nodes',
    () async {
      final calls = <String>[];
      final inbox = AllBridgesInbox(
        client: verifiedHttp((req) async {
          final name = req.url.host.split('.').first;
          if (req.url.hasQuery ||
              req.headers['Authorization'] != 'Bearer test-$name') {
            throw StateError('wrong credential');
          }
          calls.add(name);
          return switch (name) {
            'down' => throw TimeoutException('offline'),
            'denied' => http.Response('', 403),
            'old' => http.Response('', 404),
            'other' => _snapshot('wrong'),
            _ => _snapshot(name),
          };
        }),
      );
      addTearDown(inbox.dispose);
      await inbox.refresh(
        ['peer', 'down', 'denied', 'old', 'other'].map(_host).toList(),
      );
      expect(calls, hasLength(5));
      expect(inbox.nodes.map((node) => node.status), [
        InboxStatus.online,
        InboxStatus.offline,
        InboxStatus.denied,
        InboxStatus.unsupported,
        InboxStatus.mismatch,
      ]);
      expect(inbox.nodes.skip(1).expand((node) => node.rows), isEmpty);
      expect(inbox.nodes.first.rows.map((row) => row.route(null)), [
        '/session?id=agent%3Aone',
        '/session?id=agent%3Aone',
        '/companion/manage?tab=tasks&task=task1',
        '/terminal?id=term1',
      ]);
    },
  );

  test('a late response cannot restore a forgotten host', () async {
    final pending = Completer<http.Response>();
    final inbox = AllBridgesInbox(client: verifiedHttp((_) => pending.future));
    addTearDown(inbox.dispose);
    final first = inbox.refresh([_host('forgotten')]);
    await inbox.refresh([]);
    pending.complete(_snapshot('forgotten'));
    await first;
    expect(inbox.nodes, isEmpty);
  });

  testWidgets(
    'one tap routes duplicate local terminal IDs to the selected owner',
    (tester) async {
      final app = _App();
      addTearDown(app.dispose);
      final router = GoRouter(
        initialLocation: '/all-bridges',
        routes: [
          GoRoute(path: '/', builder: (_, _) => const SizedBox()),
          GoRoute(
            path: '/all-bridges',
            builder: (_, _) => AllBridgesPage(
              createInbox: () => AllBridgesInbox(
                client: verifiedHttp(
                  (req) async => _snapshot(req.url.host.split('.').first),
                ),
              ),
            ),
          ),
          GoRoute(
            path: '/terminal',
            builder: (_, s) => Text('terminal ${s.uri.queryParameters['id']}'),
          ),
        ],
      );
      addTearDown(router.dispose);
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        AppScope(
          state: app,
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('peer · 線上'), findsOneWidget);
      await tester.tap(find.widgetWithText(FilterChip, '終端機'));
      await tester.pumpAndSettle();
      await tester.tap(find.textContaining('peer · 執行中 · term1'));
      await tester.pumpAndSettle();
      expect(app.opened?.bridgeId, 'peer');
      expect(find.text('terminal term1'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'delegation is opt-in, reviewed before submission, and revocable',
    (tester) async {
      final source = _host('main');
      final client = BridgeClient(source)..status = ConnStatus.online;
      addTearDown(client.dispose);
      final posted = <Map<String, dynamic>>[];
      final policies = <Map<String, dynamic>>[];
      final manager = SubbridgeController(
        client,
        () => HostLibrary(hosts: [source]),
        (_) async {},
        transport: verifiedHttp((req) async {
          if (req.method == 'GET' && req.url.path.endsWith('/policies')) {
            return _json({
              'policies': policies,
              'audit': [],
              'sources': [
                {'sessionId': 'agent:source', 'runId': 'run1'},
              ],
            });
          }
          if (req.method == 'GET') {
            return _json({
              'bridgeId': 'main',
              'canManage': true,
              'peers': [
                {
                  'bridgeId': 'peer',
                  'name': 'Build PC',
                  'online': true,
                  'urls': ['wss://peer.example/acp'],
                  'scopes': ['delegate'],
                  'capabilities': ['delegatePolicy'],
                  'agents': [
                    {'id': 'fake', 'name': 'Fake'},
                  ],
                },
              ],
            });
          }
          final body = jsonDecode(req.body) as Map<String, dynamic>;
          posted.add(body);
          if (req.url.path.endsWith('/grant')) {
            policies.add({...body, 'id': 'policy1', 'active': 0, 'used': 0});
          } else if (req.url.path.endsWith('/revoke')) {
            policies.clear();
          }
          return _json({});
        }),
      );
      addTearDown(manager.dispose);
      client.supportsSubbridges = true;
      await manager.refresh();
      tester.view.physicalSize = const Size(390, 2000);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        MaterialApp(home: DelegationPoliciesPage(manager: manager)),
      );
      await tester.pumpAndSettle();
      Future<void> tap(String label) async {
        final f = find.text(label).last;
        await tester.ensureVisible(f);
        await tester.tap(f);
        await tester.pumpAndSettle();
      }

      await tap('新增委派授權');
      await tap('來源對話');
      await tap('agent:source');
      await tap('目標電腦');
      await tap('Build PC · peer');
      await tap('fake');
      await tap('本次執行');
      await tap('交付任務');
      final auto = find.widgetWithText(FilterChip, '自動批准允許的工具請求');
      expect(tester.widget<FilterChip>(auto).selected, isFalse);
      await tap('檢閱授權');
      expect(posted, isEmpty);
      await tap('確認授權');
      expect(posted.single, containsPair('sourceRunId', 'run1'));
      expect(posted.single['operations'], ['continue_conversation']);
      expect(posted.single['permissions'], ['user']);
      expect(posted.single['workspaces'], ['@projectless']);
      await tap('本次執行 · agent:source');
      await tap('撤銷授權');
      expect(posted, hasLength(1));
      await tap('撤銷');
      expect(posted.last, {'id': 'policy1'});
      expect(policies, isEmpty);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
