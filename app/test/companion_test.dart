import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/execution_view.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/ui/chat/chat_page.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:codeaw/ui/chat/composer.dart';
import 'package:codeaw/ui/chat/turn_summary.dart';
import 'package:codeaw/ui/chat/working_indicator.dart';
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
  Map<String, dynamic> workflowSettings = {};
  bool rejectConfigure = false;

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    switch (method) {
      case '_codeaw/companion/get':
        return {
          ...workflowSettings,
          'channels': [
            {'kind': 'telegram', 'state': 'ready', 'inbound': true, 'reactions': true},
            {'kind': 'discord', 'state': 'retrying', 'inbound': true, 'reactions': true},
          ],
        };
      case '_codeaw/companion/configure':
        final settings = (params!['settings'] as Map).cast<String, dynamic>();
        decisions.add(settings);
        if (rejectConfigure) throw StateError('Save rejected');
        return {...workflowSettings, ...settings};
      case 'session/set_config_option':
        decisions.add(params!);
        return {'configOptions': <Map<String, dynamic>>[]};
      case '_codeaw/companion/tasks/list':
        return {'tasks': [], 'workers': [], 'memories': ['tea']};
      case '_codeaw/companion/tasks/create':
        decisions.add(params!);
        return {};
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
          'usage': <String, dynamic>{'calls': 2, 'limit': 20},
          'memories': [<String, dynamic>{'name': 'color', 'description': '顏色', 'revision': 2, 'scope': 'session'}],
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
      case '_codeaw/companion/memory/read':
        return {'entry': <String, dynamic>{'name': 'color', 'revision': 2}, 'body': 'blue'};
      case '_codeaw/companion/memory/history':
        return {
          'memoryId': 'color-id',
          'revisions': [
            <String, dynamic>{'revision': 1, 'at': '2026-12-10T09:00:00Z', 'origin': 'tool', 'source': 'companion:home', 'body': 'green'},
            <String, dynamic>{'revision': 2, 'at': '2026-12-11T09:00:00Z', 'origin': 'app', 'body': 'blue'},
          ],
        };
      case '_codeaw/companion/orchestrator/get':
        return {
          'enabled': true,
          'tickets': [
            {'id': 'TASK-1', 'title': 'Fix auth', 'description': 'Check token', 'status': 'working', 'priority': 1, 'statusUpdate': 'Investigating'},
          ],
          'inbox': [
            {'id': 'INBOX-1', 'title': 'Ship v2?', 'summary': 'All tests green', 'urgency': 'important', 'kind': 'decision', 'options': ['Ship', 'Hold'], 'recommended': 'Ship', 'status': 'active'},
          ],
          'runs': [],
        };
      case '_codeaw/companion/orchestrator/inbox/resolve':
      case '_codeaw/companion/channels/configure':
        decisions.add({'method': method, ...?params});
        return {};
      case '_codeaw/companion/channels/get':
        return {
          'statuses': [],
          'config': {
            'telegram': {'configured': true, 'allowedChatIds': ['42'], 'accessMode': 'assistant'},
            'discord': {'configured': true, 'allowedChannelIds': ['99'], 'allowedUserIds': ['1'], 'accessMode': 'chat'},
            'imessage': {'configured': false, 'allowedChatIds': <String>[], 'accessMode': 'chat'},
          },
        };
      case '_codeaw/companion/schedules/approve':
      case '_codeaw/companion/memory/review':
      case '_codeaw/companion/memory/restore':
        decisions.add({'method': method, ...?params});
    }
    return <String, dynamic>{};
  }
}

Future<_Client> _manage(WidgetTester tester, String tab, {_Client? bridge}) async {
  final client = bridge ?? _Client();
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
  test('uses Orchestrator only when the bridge does not supply a bot name', () {
    expect(CompanionBrief.fromJson({'supported': true})?.name, 'Orchestrator');
    expect(CompanionBrief.fromJson({'supported': true, 'name': '  '})?.name, 'Orchestrator');
    expect(CompanionInfo({}).name, 'Orchestrator');
    expect(CompanionInfo({'name': 'Old bridge name', 'persona': {'name': 'My Bot'}}).name, 'My Bot');
  });

  testWidgets('Orchestrator preset uses a neutral avatar and saves workflow settings', (tester) async {
    final client = await _manage(tester, 'settings', bridge: _Client()..workflowSettings = {
      'persona': {'name': 'Custom bot'},
      'orchestratorMode': true,
      'autoApproveMemory': false,
    });
    final preset = find.widgetWithText(ActionChip, 'Orchestrator');
    final mode = find.widgetWithText(SwitchListTile, 'Orchestrator 模式');
    final memory = find.widgetWithText(SwitchListTile, '自動儲存記憶');
    expect(tester.widget<SwitchListTile>(mode).value, isTrue);
    expect(tester.widget<SwitchListTile>(memory).value, isFalse);
    expect(find.widgetWithText(ActionChip, '暖心貓咪'), findsNothing);
    expect(find.byIcon(Icons.smart_toy_outlined), findsOneWidget);
    expect(find.text('🐱'), findsNothing);
    await tester.tap(mode);
    await tester.tap(memory);
    await tester.tap(preset);
    await tester.pumpAndSettle();
    expect(client.decisions, isEmpty);

    final save = find.widgetWithText(FilledButton, '儲存');
    await tester.scrollUntilVisible(save, 300, scrollable: find.descendant(
      of: find.byType(CompanionSettingsForm), matching: find.byType(Scrollable),
    ).first);
    await tester.pumpAndSettle();
    client.rejectConfigure = true;
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(find.textContaining('Save rejected'), findsOneWidget);
    client.rejectConfigure = false;
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(client.decisions, hasLength(2));
    expect(client.decisions.last, containsPair('orchestratorMode', false));
    expect(client.decisions.last, containsPair('autoApproveMemory', true));
    expect(client.decisions.last, containsPair('personaPreset', 'orchestrator'));
    expect(client.decisions.last['persona'], allOf(
      containsPair('name', 'Orchestrator'),
      containsPair('personality', orchestratorPersonality),
      containsPair('petId', null),
    ));
  });

  testWidgets('older bridges do not show unsupported workflow switches', (tester) async {
    await _manage(tester, 'settings');
    expect(find.text('Orchestrator 模式'), findsNothing);
    expect(find.text('自動儲存記憶'), findsNothing);
  });

  test('reads sanitized channel statuses and tolerates older bridges', () {
    expect(CompanionInfo({}).supportsChannels, isFalse);
    expect(CompanionInfo({'channels': 'invalid'}).channels, isEmpty);
    final info = CompanionInfo({
      'channels': [
        {'kind': 'telegram', 'state': 'ready', 'inbound': true, 'reactions': true, 'token': 'ignored'},
        {'kind': 'imessage', 'state': 'ready'},
        {'kind': 'discord'},
        {'kind': 'unknown', 'state': 'ready'},
      ],
    });
    expect(info.supportsChannels, isTrue);
    expect(info.channels, [
      (kind: 'telegram', state: 'ready', inbound: true, reactions: true),
      (kind: 'imessage', state: 'ready', inbound: false, reactions: false),
    ]);
  });

  testWidgets('lists channel states and allows in-app encrypted channel configuration', (tester) async {
    final client = await _manage(tester, 'channels');
    expect(find.text('Telegram'), findsOneWidget);
    expect(find.textContaining('可收發訊息 · 支援表情回應'), findsOneWidget);
    expect(find.text('Discord'), findsOneWidget);
    expect(find.textContaining('重試連線中'), findsOneWidget);
    expect(find.text('iMessage'), findsOneWidget);
    expect(find.textContaining('未設定'), findsOneWidget);
    await tester.tap(find.text('Telegram'));
    await tester.pumpAndSettle();
    expect(find.text('設定 Telegram'), findsOneWidget);
    expect(find.text('儲存並連線'), findsOneWidget);
    await tester.tap(find.text('儲存並連線'));
    await tester.pumpAndSettle();
    expect(client.decisions.single['method'], '_codeaw/companion/channels/configure');
    expect(client.decisions.single['kind'], 'telegram');
  });

  testWidgets('renders Orchestrator Board tab with tickets and resolvable inbox items', (tester) async {
    final client = await _manage(tester, 'board');
    expect(find.textContaining('TASK-1'), findsOneWidget);
    expect(find.textContaining('INBOX-1'), findsOneWidget);
    await tester.tap(find.text('Ship（建議）'));
    await tester.pumpAndSettle();
    expect(client.decisions.single, {
      'method': '_codeaw/companion/orchestrator/inbox/resolve',
      'id': 'INBOX-1',
      'resolution': 'Ship',
    });
  });

  testWidgets('scrolls to the Channels tab on a narrow screen', (tester) async {
    tester.view.physicalSize = const Size(402, 874);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await _manage(tester, 'memory');
    final tabBar = find.byType(TabBar);
    final channels = find.descendant(of: tabBar, matching: find.text('訊息平台'));
    expect(channels.hitTestable(), findsNothing);
    await tester.drag(tabBar, const Offset(-320, 0));
    await tester.pumpAndSettle();
    expect(channels.hitTestable(), findsOneWidget);
    expect(tester.getRect(tabBar).contains(tester.getTopRight(channels)), isTrue);
    await tester.tap(channels);
    await tester.pumpAndSettle();
    expect(find.text('Telegram'), findsOneWidget);
  });

  for (final agent in ['companion', 'claude']) {
    testWidgets('$agent chat renders only the intended activity and timing', (tester) async {
      final bot = agent == 'companion';
      final id = '$agent:home';
      final client = _Client()
        ..status = ConnStatus.online
        ..setForeground(true, activeSessionId: id);
      final state = AppState(HostStore(), openSession: (_) {})
        ..client = client
        ..hub = SessionHub(client);
      addTearDown(state.dispose);
      final c = state.hub!.adopt(id, '/work', {});
      final start = DateTime.now().subtract(const Duration(seconds: 9)).millisecondsSinceEpoch;
      void event(Map<String, dynamic> data) => c.timeline.apply('_codeaw/event', {'event': data});
      void update(Map<String, dynamic> data) => c.timeline.apply('session/update', {'update': data});
      event({'type': 'state', 'state': 'running', 'turnPromptId': 'p', 'turnStartedAt': start});
      update({
        'sessionUpdate': 'tool_call', 'toolCallId': 'read', 'title': 'Read project notes', 'status': 'in_progress',
        'rawInput': {'fixture': {'internal_argument': true}},
      });
      c.timeline.flush();
      await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: ChatPage(sessionId: id))));
      await tester.pump();
      expect(find.byType(ToolCallCard), bot ? findsNothing : findsOneWidget);
      expect(find.byType(WorkingIndicator), bot ? findsNothing : findsOneWidget);
      expect(find.textContaining(RegExp(r'\d+ 秒')), bot ? findsNothing : findsWidgets);
      expect(find.text('使用工具中'), findsNothing);
      if (bot) expect(find.text('Read project notes'), findsNothing);
      update({'sessionUpdate': 'tool_call_update', 'toolCallId': 'read', 'status': 'completed'});
      update({'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': 'I checked the notes.'}});
      event({
        'type': 'state', 'state': 'idle', 'stopReason': 'end_turn',
        'completedTurn': {'promptId': 'p', 'startedAt': start, 'endedAt': start + 9000},
      });
      c.timeline.flush();
      await tester.pump();
      expect(find.byType(TurnSummaryView), bot ? findsNothing : findsOneWidget);
      expect(find.text('耗時 9 秒'), bot ? findsNothing : findsOneWidget);
      if (bot) {
        expect(find.textContaining('項工具'), findsNothing);
        expect(find.text('Read project notes'), findsNothing);
        expect(find.textContaining('internal_argument', findRichText: true), findsNothing);
        expect(find.textContaining('I checked the notes.', findRichText: true), findsOneWidget);
      }
      await tester.pumpWidget(const SizedBox());
      await c.persist();
    });
  }

  testWidgets('bot tool results expose attachments but no tool chrome or details', (tester) async {
    const id = 'companion:home';
    final client = _Client()..status = ConnStatus.online;
    final state = AppState(HostStore(), openSession: (_) {})
      ..client = client
      ..hub = SessionHub(client);
    addTearDown(state.dispose);
    final c = state.hub!.adopt(id, '/work', {});
    c.timeline.apply('session/update', {'update': {
      'sessionUpdate': 'tool_call', 'toolCallId': 'edit', 'title': 'Edit notes', 'status': 'in_progress',
    }});
    c.timeline.flush();
    await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: ChatPage(sessionId: id))));
    await tester.pump();
    expect(find.byType(BlockImage), findsNothing);
    c.timeline.apply('session/update', {'update': {
        'sessionUpdate': 'tool_call_update', 'toolCallId': 'edit', 'status': 'completed',
        'content': [
          {'type': 'content', 'content': {'type': 'text', 'text': '{"internal_output":true}'}},
          {'type': 'diff', 'path': '/work/notes', 'oldText': 'old', 'newText': 'new'},
          {'type': 'content', 'content': {'type': 'image', 'mimeType': 'image/png',
            'data': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPgn9v1HwAEKwI2+WpYHgAAAABJRU5ErkJggg=='}},
        ],
    }});
    c.timeline.flush();
    await tester.pump();
    expect(find.byType(BlockImage), findsOneWidget);
    expect(find.byType(ToolCallCard), findsNothing);
    expect(find.text('Edit notes'), findsNothing);
    expect(find.text('讀取完整輸出'), findsNothing);
    expect(find.textContaining('項工具'), findsNothing);
    expect(find.textContaining('internal_output', findRichText: true), findsNothing);
    await tester.pumpWidget(const SizedBox());
    await c.persist();
  });

  for (final platform in [TargetPlatform.iOS, TargetPlatform.android]) {
    testWidgets('$platform: searchable friendly model chips preserve the selected route', (tester) async {
      tester.view.physicalSize = platform == TargetPlatform.iOS ? const Size(834, 1210) : const Size(360, 740);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final client = _Client();
      final c = SessionController(client, 'companion:home');
      addTearDown(() { c.dispose(); client.dispose(); });
      c.timeline.configOptions = [
        {'id':'model','category':'model','currentValue':'claude-sonnet-5-5','description':'Any model your gateway serves.',
          'options': [{'name':'Claude','options':[
            for (final id in ['claude-sonnet-5-5','any/claude-opus-5-5','claude-opus-5-5',for (int i=0;i<35;i++)'any/claude-legacy-$i'])
              {'value':id,'name':id},
          ]}]},
      ];
      await tester.pumpWidget(MaterialApp(theme:ThemeData(platform:platform),home:Scaffold(body:ConfigBar(controller:c))));
      await tester.tap(find.text('Claude Sonnet 5.5'));
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.check_rounded),findsOneWidget);
      expect(find.textContaining('Any model'),findsNothing);
      expect(find.text('Claude Opus 5.5'),findsOneWidget);
      expect(find.textContaining('Legacy'),findsNothing);
      await tester.enterText(find.byType(TextField), 'any opus');
      await tester.pumpAndSettle();
      expect(find.text('Claude Opus 5.5'),findsOneWidget);
      await tester.enterText(find.byType(TextField), 'any/claude-opus-5-5');
      await tester.pumpAndSettle();
      await tester.tap(find.text('Claude Opus 5.5'));
      await tester.pumpAndSettle();
      expect(client.decisions.single['value'], 'any/claude-opus-5-5');
      expect(tester.takeException(),isNull);
    });
  }

  testWidgets('task editor sends the selected change condition and silent policy', (tester) async {
    final client = await _manage(tester,'tasks');
    await tester.tap(find.text('新增任務'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first,'茶');
    await tester.enterText(find.byType(TextField).last,'檢查');
    await tester.tap(find.text('每次執行'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('tea 變更時').last);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('完成時靜音'));
    await tester.tap(find.text('完成時靜音'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('建立'));
    await tester.pumpAndSettle();
    expect(client.decisions.single['task']['memory'],'tea');
    expect(client.decisions.single['task']['delivery'],'silent');
  });

  test('silent wake-up and failed tools leave no bot tool rows in any mode', () {
    final client = _Client();
    final c = SessionController(client,'companion:home');
    addTearDown(() { c.dispose(); client.dispose(); });
    c.timeline
      ..apply('session/update',_wakeUp('id',silentAllowed:true))
      ..apply('_codeaw/event',{'event':{'type':'state','state':'running','turnPromptId':'id','turnStartedAt':1000}})
      ..apply('_codeaw/event',{'event':{'type':'wakeup_silent','promptId':'id'}})
      ..apply('_codeaw/event',{'event':{'type':'state','state':'idle','stopReason':'end_turn','completedTurn':{'promptId':'id','startedAt':1000,'endedAt':2000}}});
    expect(chatTimelineLayout(c).items,isEmpty);
    for (final id in ['1','2','3']) {
      c.timeline.apply('session/update',{'update':{'sessionUpdate':'tool_call','toolCallId':id,'title':'Read','kind':'read','status':id=='3'?'failed':'completed'}});
    }
    for (final mode in ExecutionView.values) {
      expect(chatTimelineLayout(c, mode: mode).items, isEmpty);
    }
  });

  testWidgets('Fast stays off when the bridge sends false', (tester) async {
    expect(CompanionInfo({}).fast, isFalse);
    expect(CompanionInfo({'fast': false}).fast, isFalse);
    final client = _Client();
    final c = SessionController(client, 'companion:home');
    addTearDown(() { c.dispose(); client.dispose(); });
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: ConfigBar(controller: c))));
    expect(find.text('快速'), findsNothing);
    c.timeline.configOptions = [
      {'id': 'fast', 'name': '快速', 'type': 'boolean', 'currentValue': false},
    ];
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: ConfigBar(controller: c))));
    final chip = find.widgetWithText(FilterChip, '快速');
    expect(tester.widget<FilterChip>(chip).selected, isFalse);
    await tester.pumpAndSettle();
    expect(tester.widget<FilterChip>(chip).selected, isFalse);
    expect(client.decisions, isEmpty);
  });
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

  testWidgets('inspects memory scope, budget and previous source without changing it', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(360, 740);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final client = await _manage(tester, 'memory');
    expect(find.textContaining('2 / 20 次'), findsOneWidget);
    expect(find.textContaining('僅限來源對話'), findsOneWidget);
    for (final label in ['顏色', '版本紀錄', 'v1 · 夥伴提議']) {
      await tester.tap(find.text(label));
      await tester.pumpAndSettle();
    }
    expect(find.textContaining('green', findRichText: true), findsOneWidget);
    expect(find.textContaining('companion:home', findRichText: true), findsOneWidget);
    expect(client.decisions, isEmpty);
  }, variant: TargetPlatformVariant({TargetPlatform.android, TargetPlatform.iOS}));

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
