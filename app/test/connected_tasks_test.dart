import 'package:codeaw/ui/settings/connected_tasks.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('standalone does not authorize anything', (tester) async {
    final calls = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ListView(
            children: [
              ConnectedTasks(
                request: (method, args) async {
                  calls.add(method);
                  return <String, dynamic>{'active': false};
                },
              ),
            ],
          ),
        ),
      ),
    );
    expect(calls, isEmpty);
    await tester.tap(find.text('Tako 遠端工作'));
    await tester.pumpAndSettle();
    expect(find.text('未啟用遠端執行'), findsOneWidget);
    expect(find.text('緊急停止並撤銷此授權'), findsNothing);
    expect(calls, ['_codeaw/connected/status']);
  });
  testWidgets(
    'one local run cancellation and separately confirmed emergency stop',
    (tester) async {
      final requests = <(String, Map<String, dynamic>)>[];
      var active = true;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ListView(
              children: [
                ConnectedTasks(
                  request: (method, args) async {
                    requests.add((method, args));
                    if (method == '_codeaw/connected/stop') active = false;
                    return <String, dynamic>{
                      'deviceId': 'test',
                      'grantId': 'grant',
                      'expiresAt':
                          DateTime.now().millisecondsSinceEpoch + 100000,
                      'health': 'connected',
                      'personal': true,
                      'active': active,
                      'tasks': [
                        <String, dynamic>{
                          'alias': 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
                          'sessionId': 'owned-session',
                          'runId': 'owned-run',
                          'state': 'waiting',
                        },
                      ],
                    };
                  },
                ),
              ],
            ),
          ),
        ),
      );
      await tester.tap(find.text('Tako 遠端工作'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('要求停止'));
      await tester.pumpAndSettle();
      expect(requests[1].$1, '_codeaw/runs/cancel');
      expect(requests[1].$2, {
        'sessionId': 'owned-session',
        'runId': 'owned-run',
      });
      await tester.tap(find.text('緊急停止並撤銷此授權'));
      await tester.pumpAndSettle();
      expect(requests.where((r) => r.$1 == '_codeaw/connected/stop'), isEmpty);
      await tester.tap(find.text('停用並撤銷'));
      await tester.pumpAndSettle();
      expect(
        requests.where((r) => r.$1 == '_codeaw/connected/stop').single.$2,
        {'grantId': 'grant'},
      );
      expect(find.text('未啟用遠端執行'), findsOneWidget);
    },
  );
}
