import 'dart:async';
import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/ui/common/widgets.dart';
import 'package:codeaw/ui/companion/pet_sprite.dart';
import 'package:codeaw/data/execution_view.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/notifications.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/chat/execution_options.dart';
import 'package:codeaw/ui/chat/chat_page.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:codeaw/ui/usage/run_activity.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _Client extends BridgeClient {
  _Client()
    : super(
        HostConfig(
          name: 'test',
          urls: ['ws://localhost/acp'],
          token: 'test',
          deviceId: 'fixture',
          deviceName: 'fixture',
        ),
      );
  final events = StreamController<Map<String, dynamic>>.broadcast(sync: true);
  @override
  Stream<Map<String, dynamic>> get activity => events.stream;
  final calls = <Map<String, dynamic>>[];
  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    calls.add(params!);
    final r = <String, dynamic>{
      'sessionId': 'companion:home',
      'runId': 'one',
      'agentId': 'companion',
      'kind': 'scheduled',
      'state': 'completed',
      'delivery': 'silent',
      'createdAt': 1000,
    };
    if (method.endsWith('/events')) {
      return <String, dynamic>{
        'events': [
          <String, dynamic>{
            'seq': 1,
            'type': 'run.started',
            'occurredAt': 1000,
            'payload': {'state': 'running'},
          },
        ],
      };
    }
    if (method.endsWith('/list')) {
      return <String, dynamic>{
        'runs': [r],
        'nextBefore': params['before'] == null ? 8 : null,
      };
    }
    return <String, dynamic>{
      'run': r,
      'children': [
        <String, dynamic>{
          ...r,
          'agentId': 'worker',
          'sessionId': 'worker:two',
          'runId': 'two',
        },
      ],
      'receipts': [
        <String, dynamic>{
          'operationId': 'x',
          'capability': 'files.write',
          'status': 'confirmed',
        },
      ],
      'artifacts': [
        <String, dynamic>{'path': '/a', 'name': 'Report.txt', 'size': 200},
      ],
      'budget': {
        'usage': 'partial',
        'models': 3,
        'tools': 62,
        'children': 0,
        'limits': {'models': 8, 'children': 0},
        'tokens': 740,
      },
    };
  }

  @override
  void dispose() {
    events.close();
    super.dispose();
  }
}

void main() {
  testWidgets(
    'session rows and model chips follow the selected pet without animation',
    (tester) async {
      final client = _Client()
        ..companion = const CompanionBrief(
          enabled: true,
          configured: true,
          agentId: 'companion',
          name: 'Cat',
          petId: 'selected',
        );
      final api = CompanionApi(client);
      final state = AppState(HostStore(), openSession: (_) {})
        ..client = client
        ..companion = api;
      addTearDown(state.dispose);
      await tester.pumpWidget(
        AppScope(
          state: state,
          child: const MaterialApp(
            home: Row(
              children: [
                AgentAvatar(agentId: 'companion'),
                AgentAvatar(agentId: 'companion', size: 18),
                AgentAvatar(agentId: 'other'),
              ],
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final pets = tester.widgetList<PetSprite>(find.byType(PetSprite));
      expect(pets, hasLength(2));
      expect(pets.every((p) => p.petId == 'selected' && !p.animate), isTrue);
      api.info = CompanionInfo({
        'persona': {'name': 'Cat'},
      });
      client.setForeground(true);
      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            home: AgentAvatar(key: UniqueKey(), agentId: 'companion'),
          ),
        ),
      );
      expect(find.byType(PetSprite), findsNothing);
      expect(find.byIcon(Icons.smart_toy_outlined), findsOneWidget);
      expect(find.byIcon(Icons.pets_rounded), findsNothing);
    },
  );
  for (final (agent, saver) in [('claude', false), ('claude', true), ('companion', false), ('companion', true)]) {
    test(
      '$agent views preserve warnings, side effects and requests with data saver $saver',
      () {
        final c = _Client();
        final s = SessionController(
          c,
          '$agent:home',
          dataSaver: () => saver,
        );
        addTearDown(() {
          s.dispose();
          c.dispose();
        });
        for (final id in ['one', 'two', 'write', 'failed', 'diff']) {
          s.timeline.apply('session/update', {
            'update': {
              'sessionUpdate': 'tool_call',
              'toolCallId': id,
              'kind': 'read',
              'title': id,
              'status': id == 'failed' ? 'failed' : 'completed',
              '_meta': {
                'codeaw': {
                  'effects': id == 'write' ? ['read', 'write'] : ['read'],
                  if (id == 'diff') 'deferredTool': {'seq': 1, 'hasDiff': true},
                },
              },
            },
          });
        }
        s.timeline.apply('_codeaw/event', {
          'event': {'type': 'permission_request', 'requestId': 'p'},
        });
        s.timeline.apply('_codeaw/event', {
          'event': {'type': 'elicitation_request', 'requestId': 'q'},
        });
        s.timeline.apply('_codeaw/event', {
          'event': {'type': 'error', 'message': 'failed'},
        });
        s.timeline.apply('session/update', {
          'update': {
            'sessionUpdate': 'notice',
            'severity': 'warning',
            'title': 'warning',
          },
        });
        for (final mode in ExecutionView.values) {
          final items = chatTimelineLayout(s, mode: mode).items;
          final tools = items.whereType<ToolItem>().map((t) => t.title);
          expect(tools, agent == 'companion' ? isEmpty : containsAll(['write', 'failed', 'diff']));
          expect(items.whereType<PermissionItem>(), hasLength(1));
          expect(items.whereType<ElicitationItem>(), hasLength(1));
          expect(items.whereType<NoticeItem>(), hasLength(1));
          expect(items.whereType<ErrorItem>(), hasLength(1));
          expect(items.length, switch ((agent, mode)) {
            ('companion', _) => 4,
            (_, ExecutionView.minimal) => 7,
            (_, ExecutionView.summary) => 8,
            (_, ExecutionView.detailed) => 9,
          });
        }
        final copy = Timeline.fromSnapshot(s.timeline.toSnapshot());
        expect(
          routineRead(
            copy.items.whereType<ToolItem>().firstWhere(
              (t) => t.title == 'write',
            ),
          ),
          isFalse,
        );
      },
    );
  }
  test(
    'foreground notices follow only the current chat and silent completions stay quiet',
    () {
      final c = _Client();
      final notifier = LocalNotifier((_) {});
      final notices = <String>[];
      notifier.onForegroundNotice = (id, title, body) => notices.add(id);
      notifier.watch(c, (id) => id, (id) => id);
      c.setForeground(true, activeSessionId: 'a');
      for (final id in ['a', 'b', 'c']) {
        for (final state in ['running', 'idle', 'idle']) {
          c.events.add({'sessionId': id, 'state': state, 'silent': id == 'c'});
        }
      }
      expect(notices, ['b']);
      notifier.dispose();
      c.dispose();
    },
  );
  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    testWidgets(
      '$platform shows run hierarchy, partial usage, artifacts and receipts',
      (tester) async {
        tester.view.physicalSize = platform == TargetPlatform.iOS
            ? const Size(834, 1210)
            : const Size(360, 740);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.reset);
        final client = _Client();
        final state = AppState(HostStore(), openSession: (_) {})
          ..client = client;
        addTearDown(state.dispose);
        await tester.pumpWidget(
          AppScope(
            state: state,
            child: MaterialApp(
              theme: ThemeData(platform: platform),
              home: const RunActivityPage(
                session: 'companion:home',
                runId: 'one',
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('3 / 8'), findsOneWidget);
        expect(find.textContaining('工具呼叫 62 次'), findsOneWidget);
        expect(find.textContaining('62 /'), findsNothing);
        expect(find.textContaining('部分回報'), findsOneWidget);
        expect(find.text('子任務 · worker'), findsOneWidget);
        expect(find.text('Report.txt'), findsOneWidget);
        await tester.scrollUntilVisible(find.text('files.write'), 100);
        expect(find.text('已確認'), findsOneWidget);
        expect(tester.takeException(), isNull);
        expect(client.calls.single, {
          'sessionId': 'companion:home',
          'runId': 'one',
          'artifacts': true,
        });
        await tester.scrollUntilVisible(find.text('執行時間軸'), 100);
        await tester.pumpAndSettle();
        await tester.tap(find.text('執行時間軸'));
        await tester.pumpAndSettle();
        expect(client.calls.last, {
          'sessionId': 'companion:home',
          'runId': 'one',
        });
        expect(find.text('執行中'), findsOneWidget);
      },
    );
  }
  testWidgets('older bridges still show an enforced tool limit', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: RunBudget(
            budget: {
              'tools': 2,
              'limits': {'tools': 12, 'minutes': 10},
            },
          ),
        ),
      ),
    );
    expect(find.text('2 / 12'), findsOneWidget);
    expect(find.textContaining('上限 10 分鐘'), findsOneWidget);
    expect(find.textContaining('工具呼叫 2 次'), findsNothing);
  });

  testWidgets('uncapped interactive runs show usage counts without progress limits', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: RunBudget(
            budget: {
              'usage': 'reported',
              'models': 42,
              'tools': 120,
              'children': 5,
              'tokens': 9000,
              'limits': <String, dynamic>{},
            },
          ),
        ),
      ),
    );
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.textContaining('模型呼叫 42 次'), findsOneWidget);
    expect(find.textContaining('工具呼叫 120 次'), findsOneWidget);
    expect(find.textContaining('子任務 5 個'), findsOneWidget);
    expect(find.textContaining('9000 tokens'), findsOneWidget);
  });

  testWidgets('activity pagination keeps the first page', (tester) async {
    final client = _Client();
    final state = AppState(HostStore(), openSession: (_) {})..client = client;
    addTearDown(state.dispose);
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(home: RunActivityPage()),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('載入較早紀錄'));
    await tester.pumpAndSettle();
    expect(client.calls.last, {'all': true, 'before': 8});
    expect(find.textContaining('靜音'), findsNWidgets(2));
  });
  testWidgets('scope preview shows full target and never grants', (
    tester,
  ) async {
    final c = _Client();
    final s = SessionController(c, 'companion:home');
    addTearDown(() {
      s.dispose();
      c.dispose();
    });
    final req = PendingRequest('session/request_permission', {
      'toolCall': <String, dynamic>{
        'title': 'Move',
        'rawInput': {'destination': 'test-path'},
        '_meta': {
          'codeaw': {
            'effects': ['read', 'write'],
          },
        },
      },
      'options': [
        <String, dynamic>{'kind': 'allow_always'},
      ],
    }, CancelToken());
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PermissionPreview(request: req, controller: s),
        ),
      ),
    );
    await tester.tap(find.textContaining('讀取、寫入'));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('test-path', findRichText: true),
      findsOneWidget,
    );
    expect(find.textContaining('持續允許'), findsOneWidget);
    expect(c.calls, isEmpty);
  });

  for (final (capability, action, title, input, scope) in [
    ('orchestrator.workers', 'spawn', '委派工作給協作者',
      {'agentId': 'codex', 'cwd': r'C:\work\demo', 'prompt': 'Fix a failing test'}, '任務內容：Fix a failing test'),
    ('orchestrator.git', 'create_pr', '開啟 Pull Request',
      {'title': 'Fix a test', 'head': 'fix/test', 'base': 'main', 'body': 'Verified in CI'}, '目標分支：main'),
  ]) {
    testWidgets('bot $action approval is readable without raw JSON', (tester) async {
      const id = 'companion:home';
      final client = _Client()..status = ConnStatus.online;
      final state = AppState(HostStore(), openSession: (_) {})
        ..client = client
        ..hub = SessionHub(client);
      addTearDown(state.dispose);
      final controller = state.hub!.adopt(id, '', {});
      final token = CancelToken();
      addTearDown(token.cancel);
      final tool = <String, dynamic>{
        'toolCallId': 'tool', 'title': '$capability: $action',
        'rawInput': {'action': action, ...input, 'fixture': {'nested': true}},
        '_meta': {'codeaw': {'capability': capability, 'effects': ['execute']}},
      };
      final options = [
        {'kind': 'allow_once', 'optionId': 'allow_once', 'name': '允許'},
        {'kind': 'reject_once', 'optionId': 'reject_once', 'name': '拒絕'},
      ];
      controller.timeline.apply('_codeaw/event', {'event': {
        'type': 'permission_request', 'requestId': 'permission', 'toolCall': tool, 'options': options,
      }});
      final answer = controller.onServerRequest('session/request_permission', {
        'sessionId': id, 'toolCall': tool, 'options': options,
        '_meta': {'codeaw': {'requestId': 'permission'}},
      }, token);
      await tester.pumpWidget(AppScope(state: state, child: const MaterialApp(home: ChatPage(sessionId: id))));
      await tester.pump();
      expect(find.text('需要批准：$title'), findsOneWidget);
      expect(find.byType(PermissionCard), findsNothing);
      expect(find.text('允許'), findsOneWidget);
      expect(find.textContaining('"fixture"', findRichText: true), findsNothing);
      await tester.tap(find.textContaining('檢視授權範圍'));
      await tester.pumpAndSettle();
      expect(find.byWidgetPredicate((widget) => widget is SelectableText && (widget.data?.contains(scope) ?? false)), findsOneWidget);
      expect(find.textContaining('"fixture"', findRichText: true), findsNothing);
      await tester.tap(find.text('返回'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('拒絕'));
      expect(await answer, {'outcome': {'outcome': 'selected', 'optionId': 'reject_once'}});
      await tester.pumpWidget(const SizedBox());
      await controller.persist();
    });
  }
}
