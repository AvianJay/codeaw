import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/companion/companion_manage.dart';
import 'package:flutter/material.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, dynamic> _wakeUp(String promptId, {bool silentAllowed = false}) => {
      'update': {
        'sessionUpdate': 'user_message_chunk',
        'content': {'type': 'text', 'text': '⏰ 例行關心'},
        '_meta': {
          'codeaw': {
            'mid': 'u-$promptId',
            'promptId': promptId,
            'wakeup': {'scheduleId': 's_1', 'label': '例行關心', 'silentAllowed': silentAllowed},
          },
        },
      },
    };

class _Client extends BridgeClient {
  _Client() : super(HostConfig(name: 'PC', urls: ['ws://localhost/acp'], token: 't', deviceId: 'phone', deviceName: 'phone'));

  final decisions = <Map<String, dynamic>>[];

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    switch (method) {
      case '_codeaw/companion/schedules/list':
        return {
          'schedules': [
            <String, dynamic>{
              'id': 's', 'kind': 'daily', 'time': '08:00', 'label': '喝水', 'prompt': '提醒我喝水',
              'sessionId': 'companion:home', 'createdBy': 'companion',
              if (decisions.isEmpty) 'reviewId': 'version1',
              'enabled': decisions.isNotEmpty,
            },
          ],
        };
      case '_codeaw/companion/memory/list':
        return {
          'proposals': [
            if (decisions.isEmpty)
              <String, dynamic>{
                'id': 'm', 'op': 'write', 'origin': 'tool', 'source': 'companion:home',
                'input': <String, dynamic>{'name': 'tea', 'type': 'user', 'description': '喜好', 'body': '喜歡烏龍茶'},
              },
          ],
          'deleted': [
            <String, dynamic>{'id': 'old', 'name': 'coffee', 'deletedAt': '2026-12-10T09:00:00Z'},
          ],
        };
      case '_codeaw/companion/schedules/approve':
      case '_codeaw/companion/memory/review':
      case '_codeaw/companion/memory/restore':
        decisions.add({'method': method, ...?params});
    }
    return <String, dynamic>{};
  }
}

Future<_Client> _manage(WidgetTester tester, String tab) async {
  final client = _Client();
  final state = AppState(HostStore(), openSession: (_) {})..companion = CompanionApi(client);
  addTearDown(() {
    state.dispose();
    client.dispose();
  });
  await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: CompanionManagePage(tab: tab))));
  await tester.pumpAndSettle();
  return client;
}

void main() {
  testWidgets('reviews a schedule before exposing enable and run actions', (tester) async {
    final client = await _manage(tester, 'schedules');
    expect(find.byType(Switch), findsNothing);
    await tester.tap(find.text('待審核'));
    await tester.pumpAndSettle();
    expect(find.textContaining('提醒我喝水', findRichText: true), findsOneWidget);
    expect(find.textContaining('companion:home', findRichText: true), findsOneWidget);
    expect(client.decisions, isEmpty);
    await tester.tap(find.text('批准並啟用'));
    await tester.pumpAndSettle();
    expect(client.decisions.single, {'method': '_codeaw/companion/schedules/approve', 'id': 's', 'reviewId': 'version1'});
    expect(tester.widget<Switch>(find.byType(Switch)).value, isTrue);
  });

  testWidgets('shows memory suggestion content, discards it and restores by deletion ID', (tester) async {
    final client = await _manage(tester, 'memory');
    await tester.tap(find.text('待審核 · 新增記憶'));
    await tester.pumpAndSettle();
    expect(find.textContaining('喜歡烏龍茶', findRichText: true), findsOneWidget);
    await tester.tap(find.text('捨棄'));
    await tester.pumpAndSettle();
    expect(client.decisions.single, {'method': '_codeaw/companion/memory/review', 'id': 'm', 'accept': false});
    await tester.tap(find.textContaining('最近忘記'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('復原'));
    await tester.pumpAndSettle();
    expect(client.decisions.last, {'method': '_codeaw/companion/memory/restore', 'id': 'old'});
  });

  test('a wake-up is marked as one, and a silent check-in disappears, also from the cache', () {
    final t = Timeline()
      ..apply('session/update', _wakeUp('11111111-1111-4111-8111-111111111111'))
      ..apply('session/update', _wakeUp('22222222-2222-4222-8222-222222222222', silentAllowed: true))
      ..apply('_codeaw/event', {
        'event': {'type': 'wakeup_silent', 'promptId': '22222222-2222-4222-8222-222222222222'},
      });
    final messages = t.items.whereType<MessageItem>().toList();
    expect(messages, hasLength(1));
    expect(messages.single.wakeup, {'scheduleId': 's_1', 'label': '例行關心', 'silentAllowed': false});
    final restored = Timeline.fromSnapshot(t.toSnapshot());
    expect(restored.items.whereType<MessageItem>().single.wakeup?['label'], '例行關心');
  });

  test('companion settings and schedules read the bridge shapes', () {
    final brief = CompanionBrief.fromJson({'supported': true, 'enabled': true, 'configured': false, 'agentId': 'companion', 'name': '小橘', 'petId': 'miu-meo'});
    expect(brief?.name, '小橘');
    expect(brief?.configured, isFalse);
    expect(CompanionBrief.fromJson({'enabled': true}), isNull);
    expect(CompanionSchedule({'id': 's', 'kind': 'interval', 'everyMinutes': 180, 'from': '09:00', 'to': '22:00'}).when, '每 3 小時（09:00–22:00）');
    expect(CompanionSchedule({'id': 's', 'kind': 'weekly', 'time': '08:00', 'days': [1, 3]}).when, '每週一、三 08:00');
    expect(CompanionSchedule({'id': 's', 'kind': 'daily', 'time': '07:30'}).when, '每天 07:30');
    final info = CompanionInfo({
      'persona': {'name': '喵喵', 'petId': 'miu-meo'},
      'mcpServers': [
        {'name': 'winuse', 'source': 'claude'},
      ],
      'pets': [
        {'id': 'miu-meo', 'displayName': 'Miu Meu'},
      ],
    });
    expect(info.mode, 'ask');
    expect(info.importClaudeMcp, isFalse);
    expect(info.petId, 'miu-meo');
    expect(info.mcpServers.single.name, 'winuse');
    expect(info.pets.single.displayName, 'Miu Meu');
  });
}
