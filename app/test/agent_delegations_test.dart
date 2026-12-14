import 'package:codeaw/ui/settings/agent_delegations.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

typedef Json = Map<String, dynamic>;

void main() {
  late List<Json> actions;
  late Json status;
  setUp(() {
    actions = [];
    status = {
      'active': true,
      'grantId': 'grant',
      'deviceId': 'paired',
      'revision': 0,
      'health': 'connected',
      'incoming': false,
      'outgoing': false,
      'expiresAt': DateTime.now().millisecondsSinceEpoch + 100000,
      'destination': 'https://model.example · Small',
      'review': <Json>[],
      'items': <Json>[],
    };
  });
  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: AgentDelegations(
              request: (method, args) async {
                expect(method, '_codeaw/connected/delegation');
                if (args['action'] == 'list') return status;
                actions.add(args);
                return <String, dynamic>{'ok': true};
              },
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Tako 代理委派'));
    await tester.pumpAndSettle();
  }

  Future<void> tap(WidgetTester tester, String text) async {
    final target = find.text(text);
    await tester.ensureVisible(target);
    await tester.pumpAndSettle();
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  testWidgets(
    'off by default, foreground confirms each direction against the same grant revision',
    (tester) async {
      await open(tester);
      expect(
        tester
            .widgetList<SwitchListTile>(find.byType(SwitchListTile))
            .every((w) => !w.value),
        isTrue,
      );
      await tap(tester, '夥伴可向 Tako 提出委派');
      expect(actions, isEmpty);
      await tap(tester, '返回');
      expect(actions, isEmpty);
      await tap(tester, '接收 Tako 的委派');
      await tap(tester, '啟用');
      expect(actions.single, {
        'grantId': 'grant',
        'action': 'set',
        'direction': 'incoming',
        'enabled': true,
        'revision': 0,
      });
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'inbound decision only transmits the exact preview and no editable payload',
    (tester) async {
      status['incoming'] = true;
      status['review'] = [
        <String, dynamic>{
          'parent': 'root',
          'child': 'child',
          'key': 'id',
          'review': 'seal',
          'text': 'sample request',
          'expiresAt': status['expiresAt'],
        },
      ];
      await open(tester);
      await tap(tester, '檢查並批准');
      expect(find.textContaining('sample request'), findsNWidgets(2));
      expect(
        find.textContaining('https://model.example · Small'),
        findsNWidgets(2),
      );
      expect(actions, isEmpty);
      await tap(tester, '僅批准這次');
      expect(actions.single, {
        'grantId': 'grant',
        'action': 'accept',
        'key': 'id',
        'review': 'seal',
      });
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'sender shows foreign ownership, distinguishes pending stop and never resubmits on refresh',
    (tester) async {
      status['outgoing'] = true;
      status['items'] = [
        <String, dynamic>{
          'key': 'receipt',
          'parent': 'alias',
          'child': 'leaf',
          'direction': 'toTako',
          'owner': 'Tako',
          'state': 'cancelling',
          'revision': 3,
          'cancelRequested': true,
          'expiresAt': status['expiresAt'],
        },
      ];
      await open(tester);
      await tap(tester, 'Codeaw → Tako');
      expect(find.textContaining('執行者：Tako'), findsOneWidget);
      expect(find.text('已要求停止，尚未確認'), findsOneWidget);
      expect(find.text('要求停止委派'), findsNothing);
      status['items'][0]['state'] = 'unknown';
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
      expect(find.text('執行結果不明，請勿重派'), findsOneWidget);
      expect(actions, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
