import 'dart:async';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/ui/sessions/runtime_inbox.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _Client extends BridgeClient {
  _Client()
    : super(
        HostConfig(
          name: 'PC',
          urls: ['ws://localhost/acp'],
          token: 't',
          deviceId: 'phone',
          deviceName: 'phone',
        ),
      ) {
    status = ConnStatus.online;
    supportsInbox = true;
    managedQuota = true;
  }
  final calls = <(String, Map?)>[];
  final loads = <Completer<Map>>[];
  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    calls.add((method, params));
    if (method == '_codeaw/inbox/list' && loads.isNotEmpty) {
      return loads.removeAt(0).future;
    }
    return <String, dynamic>{};
  }

  @override
  void notify(String method, [Map<String, dynamic>? params]) =>
      calls.add((method, params));
}

void main() {
  late _Client client;
  setUp(() => client = _Client());
  tearDown(() => client.dispose());
  final data = {
    'pending': [
      {
        'sessionId': 'other:chat',
        'kind': 'permission',
        'revision': 1,
        'expiresAt': 2000000000000,
      },
    ],
    'uncertain': [
      {
        'sessionId': 'a:chat',
        'capability': 'write',
        'operationId': 'op-1',
        'updatedAt': 1700000000000,
        'revision': 3,
      },
    ],
  };
  testWidgets(
    'narrow Inbox opens a different chat and never replays an uncertain operation',
    (tester) async {
      String? opened;
      client.inbox = InboxEntry.parse(data).toList();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 240,
              child: RuntimeInbox(
                client: client,
                sessions: const [],
                onOpen: (id) => opened = id,
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.textContaining('待批准'));
      expect(opened, 'other:chat');
      await tester.tap(find.text('查核'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('返回'));
      await tester.pumpAndSettle();
      expect(client.calls, isEmpty);
      await tester.tap(find.text('查核'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('我已查核結果'));
      await tester.pumpAndSettle();
      expect(client.calls.map((r) => r.$1), [
        '_codeaw/inbox/reconcile',
        '_codeaw/inbox/list',
      ]);
      expect(client.calls.first.$2, {
        'sessionId': 'a:chat',
        'operationId': 'op-1',
        'revision': 3,
      });
      expect(client.inbox, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );
  test('out-of-order refresh cannot resurrect a resolved request', () async {
    final old = Completer<Map>();
    client.loads.add(old);
    final first = client.refreshInbox();
    await client.refreshInbox();
    old.complete(data);
    await first;
    expect(client.inbox, isEmpty);
  });
  test(
    'managed quota has one owner and stop targets just the active run',
    () async {
      final controller = SessionController(client, 'fake:s');
      addTearDown(controller.dispose);
      void event(Map<String, dynamic> value) => controller.onMessage(
        SessionMessage('_codeaw/event', {
          'sessionId': 'fake:s',
          'event': value,
        }),
      );
      event({'type': 'state', 'state': 'running', 'runId': 'run-1'});
      controller.cancel();
      expect(client.calls.single.$1, '_codeaw/runs/cancel');
      expect(client.calls.single.$2, {'runId': 'run-1', 'sessionId': 'fake:s'});
      event({'type': 'error', 'message': 'quota exhausted'});
      expect(controller.quotaContinuationPending, isFalse);
      expect(await controller.continueAfterQuota(), isFalse);
      client.managedQuota = client.supportsInbox = false;
      event({'type': 'error', 'message': 'quota exhausted'});
      expect(controller.quotaContinuationPending, isTrue);
      controller.cancel();
      expect(client.calls.last.$1, 'session/cancel');
    },
  );
}
