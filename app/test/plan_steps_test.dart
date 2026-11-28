import 'dart:convert';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/models.dart';
import 'package:codeaw/data/plan.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/sessions_model.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/data/tool_display.dart';
import 'package:codeaw/ui/chat/chat_page.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:codeaw/ui/chat/plan_view.dart';
import 'package:codeaw/ui/chat/working_indicator.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, dynamic> _updateStepsTool({
  String id = 'call_1',
  String? name = 'update_steps',
  String title = 'Run update_steps',
  String status = 'completed',
  required List<Map<String, dynamic>> steps,
  Map<String, dynamic>? meta,
  Object? rawOutput,
}) => {
  'sessionUpdate': 'tool_call',
  'toolCallId': id,
  'title': title,
  'name': ?name,
  'kind': 'other',
  'status': status,
  'rawInput': {'steps': steps},
  '_meta': ?meta,
  'rawOutput': ?rawOutput,
};

SessionController _controller() => SessionController(
  BridgeClient(HostConfig(name: 'test', urls: ['ws://localhost:1'], token: 'test', deviceId: 'test', deviceName: 'test')),
  'antigravity:test',
);

void main() {
  group('PlanChecklist parsing and timeline sync', () {
    test('parses Antigravity ACP and headless update_steps, all 5 statuses, and ignores unrelated tools', () {
      final checklist = PlanChecklist.fromTool(
        name: 'update_steps',
        title: 'Run update_steps',
        input: {
          'steps': [
            {'title': 'Verify repo', 'status': 'done'},
            {'title': 'Collect logs', 'status': 'in_progress'},
            {'title': 'Run QA', 'status': 'in_progress'},
            {'title': 'Optional check', 'status': 'skipped'},
            {'title': 'Flaky test', 'status': 'failed'},
            {'title': 'Release', 'status': 'pending'},
          ],
        },
      );
      expect(checklist, isNotNull);
      expect(checklist!.total, 6);
      expect(checklist.completed, 1);
      expect(checklist.skipped, 1);
      expect(checklist.failed, 1);
      expect(checklist.inProgress.map((s) => s.title), ['Collect logs', 'Run QA']);
      expect(checklist.summary, 'Collect logs（+1）');
      expect(checklist.steps.map((s) => s.acpStatus), ['completed', 'in_progress', 'in_progress', 'completed', 'pending', 'pending']);

      // Round-trip through ACP plan entries keeps skipped and failed intact via _meta.codeaw.status.
      final roundTripped = PlanChecklist.fromPlanEntries([for (final s in checklist.steps) s.toPlanEntry()]);
      expect(roundTripped.steps.map((s) => s.status), checklist.steps.map((s) => s.status));

      // Headless AGY emits title: "update_steps" without a `name` field.
      final headless = PlanChecklist.fromTool(
        title: 'update_steps',
        input: {
          'steps': [
            {'title': 'Step A', 'status': 'done'},
            {'title': 'Step B', 'status': 'skipped'},
          ],
        },
      );
      expect(headless?.allFinished, isTrue);
      expect(headless?.summary, '已完成（略過 1 項）');

      // Shell commands mentioning update_steps must never match.
      expect(
        PlanChecklist.fromTool(
          name: 'run_command',
          title: 'echo update_steps',
          input: {'steps': [{'title': 'nope', 'status': 'done'}]},
        ),
        isNull,
      );

      expect(
        toolTitle(
          name: 'update_steps',
          title: 'Run update_steps',
          rawInput: {
            'steps': [
              {'title': 'Build', 'status': 'done'},
              {'title': 'Test', 'status': 'in_progress'},
            ],
          },
        ),
        '步驟 1/2 · Test',
      );
      expect(toolTitle(name: 'update_steps', title: 'Run update_steps'), '更新步驟');
    });

    test('syncs top-level update_steps into Timeline.plan without letting subagents, failures or older replay clobber it', () {
      final t = Timeline();
      t.apply('session/update', {
        'update': _updateStepsTool(
          id: 'c1',
          steps: [
            {'title': 'Step 1', 'status': 'in_progress'},
            {'title': 'Step 2', 'status': 'pending'},
          ],
        ),
        '_meta': {'codeaw': {'seq': 10}},
      });
      // Subagent checklist must not overwrite the root plan.
      t.apply('session/update', {
        'update': _updateStepsTool(
          id: 'sub1',
          steps: [{'title': 'Child task', 'status': 'in_progress'}],
          meta: {'parentToolCallId': 'agent1'},
        ),
        '_meta': {'codeaw': {'seq': 15}},
      });
      // Failed checklist call must not overwrite the root plan.
      t.apply('session/update', {
        'update': _updateStepsTool(
          id: 'fail1',
          status: 'failed',
          steps: [{'title': 'Broken', 'status': 'pending'}],
        ),
        '_meta': {'codeaw': {'seq': 18}},
      });
      t.flush();
      expect(t.planChecklist.steps.map((s) => (s.title, s.status)), [
        ('Step 1', PlanStepStatus.inProgress),
        ('Step 2', PlanStepStatus.pending),
      ]);

      // Tail-page replay: newer plan snapshot (seq 50) arrives before an older update_steps (seq 30).
      final replayed = Timeline();
      replayed.apply('session/update', {
        'update': {
          'sessionUpdate': 'plan',
          'entries': [
            {'content': 'Step 1', 'status': 'completed', 'priority': 'medium'},
            {'content': 'Step 2', 'status': 'in_progress', 'priority': 'medium'},
          ],
        },
        '_meta': {'codeaw': {'seq': 50}},
      });
      replayed.apply('session/update', {
        'update': _updateStepsTool(
          id: 'older',
          steps: [
            {'title': 'Step 1', 'status': 'in_progress'},
            {'title': 'Step 2', 'status': 'pending'},
          ],
        ),
        '_meta': {'codeaw': {'seq': 30}},
      });
      replayed.flush();
      expect(replayed.planChecklist.completed, 1);
      expect(replayed.planChecklist.summary, 'Step 2');

      // Older cached snapshot (plan: null, no planRevision) recovers plan from its latest update_steps tool.
      final snapshot = Map<String, dynamic>.from(jsonDecode(jsonEncode(t.toSnapshot())) as Map);
      snapshot['plan'] = null;
      snapshot.remove('planRevision');
      final restored = Timeline.fromSnapshot(snapshot);
      expect(restored.planChecklist.total, 2);
      expect(restored.planChecklist.summary, 'Step 1');
    });
  });

  group('StepsToolCard and PlanPanel UI', () {
    testWidgets('renders update_steps as a checklist card and sticky PlanPanel instead of raw JSON', (tester) async {
      final host = HostConfig(name: 'PC', urls: ['ws://localhost:1'], token: 't', deviceId: 'd1', deviceName: 'Pixel');
      final client = BridgeClient(host)
        ..status = ConnStatus.online
        ..agents = [AgentInfo(id: 'antigravity', name: 'Antigravity CLI (ACP)', status: 'ready')];
      final state = AppState(HostStore(), openSession: (_) {})
        ..host = host
        ..client = client
        ..loaded = true;
      state.hub = SessionHub(client);
      state.sessions = SessionsModel(client);
      final c = state.hub!.adopt('antigravity:demo', r'D:\proj\PixelXpert-Next', {'_meta': {'codeaw': {'lastSeq': 0}}});
      c.timeline.apply('session/update', {
        'update': _updateStepsTool(
          id: 'call_steps',
          steps: [
            {'title': 'Verify repository and device environment', 'status': 'done'},
            {'title': 'Collect initial logs and framework artifacts', 'status': 'in_progress'},
            {'title': 'Optional legacy hook', 'status': 'skipped'},
            {'title': 'Reproduce crash on emulator', 'status': 'failed'},
            {'title': 'Build final release artifacts and report', 'status': 'pending'},
          ],
        ),
        '_meta': {'codeaw': {'seq': 21}},
      });
      c.timeline.flush();

      tester.view.physicalSize = const Size(360, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            home: MediaQuery(
              data: const MediaQueryData(textScaler: TextScaler.linear(1.2)),
              child: ChatPage(sessionId: c.sessionId, cwd: c.cwd),
            ),
          ),
        ),
      );
      await tester.pump();

      // Top sticky PlanPanel and inline StepsToolCard both show progress and active step, never raw JSON or "Run update_steps".
      expect(find.byType(PlanPanel), findsOneWidget);
      expect(find.byType(StepsToolCard), findsOneWidget);
      expect(find.textContaining('計畫 1/5', findRichText: true), findsOneWidget);
      expect(find.textContaining('步驟 1/5', findRichText: true), findsOneWidget);
      expect(find.text('Collect initial logs and framework artifacts'), findsNWidgets(2));
      expect(find.textContaining('Run update_steps'), findsNothing);
      expect(find.textContaining('"steps"'), findsNothing);

      // Expand the inline StepsToolCard and verify every step renders cleanly without raw JSON.
      await tester.tap(find.byType(StepsToolCard));
      await tester.pump();
      expect(find.textContaining('Verify repository and device environment', findRichText: true), findsOneWidget);
      expect(find.textContaining('Optional legacy hook', findRichText: true), findsOneWidget);
      expect(find.textContaining('已略過', findRichText: true), findsOneWidget);
      expect(find.textContaining('1 項失敗', findRichText: true), findsNWidgets(2));
      expect(find.textContaining('Reproduce crash on emulator  失敗', findRichText: true), findsOneWidget);
      expect(find.textContaining('Build final release artifacts and report', findRichText: true), findsOneWidget);
      expect(find.textContaining('"steps"'), findsNothing);
      expect(tester.takeException(), isNull);

      // Expand the top PlanPanel as well.
      await tester.tap(find.byType(PlanPanel));
      await tester.pump();
      expect(find.byType(PlanStepList), findsNWidgets(2));
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox());
      state.hub!.dispose();
      state.sessions!.dispose();
      client.dispose();
    });

    testWidgets('shows working indicator label and failed update_steps error output cleanly', (tester) async {
      final c = _controller();
      addTearDown(c.dispose);
      c.timeline.setTurnState('running');
      c.timeline.apply('session/update', {
        'update': _updateStepsTool(
          id: 'active',
          status: 'in_progress',
          steps: [
            {'title': 'Inspect repo', 'status': 'done'},
            {'title': 'Run tests', 'status': 'in_progress'},
          ],
        ),
      });
      c.timeline.apply('session/update', {
        'update': _updateStepsTool(
          id: 'errored',
          status: 'failed',
          steps: [{'title': 'Invalid step', 'status': 'pending'}],
          rawOutput: 'Permission denied',
        ),
      });
      c.timeline.flush();

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ListView(
              children: [
                for (final item in c.timeline.rootItems) TimelineItemView(key: ValueKey(item.key), item: item, controller: c, isLast: false),
                WorkingIndicator(timeline: c.timeline),
              ],
            ),
          ),
        ),
      );
      expect(find.text('更新步驟中…'), findsOneWidget);
      expect(find.text('步驟 1/2 · Run tests'), findsOneWidget);

      await tester.tap(find.textContaining('步驟 0/1', findRichText: true));
      await tester.pump();
      expect(find.text('Permission denied'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    });
  });
}
