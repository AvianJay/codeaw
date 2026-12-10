import 'package:codeaw/data/companion.dart';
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

void main() {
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
    expect(info.petId, 'miu-meo');
    expect(info.mcpServers.single.name, 'winuse');
    expect(info.pets.single.displayName, 'Miu Meu');
  });
}
