import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:codeaw/ui/companion/shared_memory_page.dart';

typedef _Map = Map<String, Object?>;
const _grant = 'aaaaaaaaaaaaaaaaaaaaa';
const _device = 'ddddddddddddddddddddd';
const _id = 'abb6e20f-0945-4a50-a117-335e303d3457';
const _side = 'codeaw';
const _other = 'tako';

void main() {
  late _Map? current;
  late List<_Map> writes;
  late bool conflict;
  late int selected;
  late int expires;
  setUp(() {
    writes = [];
    current = null;
    conflict = false;
    selected = 0;
    expires = DateTime.now().millisecondsSinceEpoch + 120000;
  });
  Future<_Map> request(String action, _Map params) async {
    expect(params['grantId'], _grant);
    final base = {'v': 1, 'grantId': _grant};
    if (action == 'list') {
      expect(params.length, 1);
      return {
        ...base,
        'deviceId': _device,
        'expiresAt': expires,
        'records': [?current],
      };
    }
    if (action == 'history') {
      return {
        ...base,
        'id': _id,
        'history': [
          {'revision': 1, 'author': _other, 'action': 'put', 'updatedAt': 123},
        ],
      };
    }
    expect(action, 'change');
    writes.add(params);
    if (conflict) return {'conflict': true};
    final review = params['action'] == 'accept';
    final next = (params['expected'] as int) + (review ? 0 : 1);
    current = review
        ? {...current!, 'linked': true}
        : {
            'id': params['id'],
            'revision': next,
            'origin': current?['origin'] ?? _side,
            'author': _side,
            'kind': params['kind'] ?? current?['kind'],
            'value': params['value'],
            'linked': false,
            'updatedAt': 234,
          };
    return {...base, 'revision': next, 'id': params['id']};
  }

  Future<void> open(
    WidgetTester tester, {
    PrepareSharedQuestion? prepare,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        home: SharedMemoryPage(
          call: request,
          prepareQuestion: prepare,
          grantId: _grant,
          deviceId: _device,
          server: 'https://fixture.test',
          side: _side,
          summaries: () async {
            selected++;
            return ['Selected example', 'Never upload this one'];
          },
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> tap(WidgetTester tester, String name) async {
    final finder = find.text(name);
    await tester.ensureVisible(finder);
    await tester.tap(finder);
    await tester.pumpAndSettle();
  }

  _Map peer() => {
    'id': _id,
    'revision': 1,
    'origin': _other,
    'author': _other,
    'kind': 'identity',
    'value': 'Sky',
    'linked': false,
    'updatedAt': 123,
  };
  testWidgets('copy only after preview; no unselected text or source details', (
    tester,
  ) async {
    await open(tester);
    expect(selected, 0);
    await tap(tester, '從本機選一筆');
    await tap(tester, 'Selected example');
    expect(find.textContaining('https://fixture.test'), findsOneWidget);
    expect(find.textContaining('Den 管理者'), findsOneWidget);
    await tap(tester, '取消');
    expect(writes, isEmpty);
    await tap(tester, '從本機選一筆');
    await tap(tester, 'Selected example');
    await tester.enterText(find.byType(TextField), 'Edited copy');
    await tester.pump();
    await tap(tester, '分享這一版');
    expect(writes.single['value'], 'Edited copy');
    expect(writes.single['expected'], 0);
    expect(
      writes.single.keys,
      unorderedEquals([
        'grantId',
        'id',
        'operation',
        'v',
        'action',
        'expected',
        'kind',
        'value',
      ]),
    );
    expect(writes.single.toString(), isNot(contains('Never upload')));
    expect(find.textContaining('等待對方確認'), findsOneWidget);
    await tap(tester, '移除');
    await tap(tester, '兩端移除');
    expect(writes.last['action'], 'delete');
    expect(find.text('Edited copy'), findsNothing);
    expect(find.text('已移除的項目'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
  testWidgets(
    'nickname requires peer review and re-review after a new revision',
    (tester) async {
      current = peer();
      await open(tester);
      expect(find.text('Sky'), findsNothing);
      expect(find.textContaining('待你確認'), findsOneWidget);
      await tap(tester, '檢視');
      expect(find.text('Sky'), findsOneWidget);
      await tap(tester, '確認這一版');
      expect(writes.single, {
        'v': 1,
        'grantId': _grant,
        'action': 'accept',
        'expected': 1,
        'id': _id,
      });
      expect(find.textContaining('兩端已連結'), findsOneWidget);
      await tap(tester, '來源與版本');
      expect(find.textContaining('v1 ·'), findsWidgets);
      await tap(tester, '關閉');
      current = {...peer(), 'revision': 2, 'value': 'Next'};
      await tester.pump(const Duration(seconds: 21));
      await tester.pumpAndSettle();
      expect(find.textContaining('待你確認'), findsOneWidget);
      expect(find.text('Sky'), findsNothing);
      expect(find.text('Next'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
  testWidgets(
    'stale decision conflicts and revoked or deleted content is cleared',
    (tester) async {
      current = peer();
      await open(tester);
      await tap(tester, '檢視');
      conflict = true;
      current = {...peer(), 'revision': 2, 'value': null};
      await tap(tester, '確認這一版');
      expect(writes.length, 1);
      expect(find.textContaining('版本衝突'), findsOneWidget);
      expect(find.text('Sky'), findsNothing);
      current = peer();
      await tester.tap(find.byTooltip('重新整理'));
      await tester.pumpAndSettle();
      expect(find.textContaining('無法確認最新狀態'), findsOneWidget);
      expect(find.text('Sky'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'shared context requires review and one fresh provider confirmation',
    (tester) async {
      current = {...peer(), 'kind': 'preference'};
      final sent = <String>[];
      await open(
        tester,
        prepare: (selection) async {
          expect(selection['id'], _id);
          expect(selection['expected'], 1);
          expect(selection['value'], 'Sky');
          return (
            destination: 'https://model.test · fixture',
            send: (String question, bool Function() live) async {
              expect(live(), isTrue);
              sent.add(question);
              return 'Use Sky';
            },
          );
        },
      );
      expect(find.text('用這版問助理'), findsNothing);
      await tap(tester, '檢視');
      await tap(tester, '確認這一版');
      await tap(tester, '用這版問助理');
      expect(find.textContaining('https://model.test'), findsOneWidget);
      expect(find.text('Sky'), findsWidgets);
      await tap(tester, '取消');
      expect(sent, isEmpty);
      await tap(tester, '用這版問助理');
      await tester.enterText(find.byType(TextField), 'Question');
      await tester.pump();
      await tap(tester, '僅這一次送出');
      expect(sent, ['Question']);
      expect(find.text('Use Sky'), findsOneWidget);
      expect(writes.length, 1);
      current = {
        ...peer(),
        'kind': 'preference',
        'revision': 2,
        'value': 'Changed',
      };
      await tester.pump(const Duration(seconds: 21));
      await tester.pumpAndSettle();
      expect(find.text('Use Sky'), findsNothing);
      expect(find.text('用這版問助理'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('an open consent dialog closes when the grant is lost', (
    tester,
  ) async {
    current = {...peer(), 'kind': 'memory', 'linked': true};
    await open(
      tester,
      prepare: (_) async => (
        destination: 'safe model',
        send: (String _, bool Function() live) async =>
            throw StateError('Never send'),
      ),
    );
    await tap(tester, '用這版問助理');
    expect(find.text('safe model'), findsOneWidget);
    expires = 1;
    await tester.pump(const Duration(seconds: 21));
    await tester.pumpAndSettle();
    expect(find.text('safe model'), findsNothing);
    expect(find.text('Sky'), findsNothing);
    expect(find.textContaining('無法確認最新狀態'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
