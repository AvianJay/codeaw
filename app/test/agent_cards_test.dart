import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/data_saver.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/notifications.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/chat/agent_cards.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:flutter/material.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

class _Notifications extends Fake implements FlutterLocalNotificationsPlugin {
  late InitializationSettings platforms;
  late DidReceiveNotificationResponseCallback tapped;
  NotificationDetails? shown;
  String? session;

  @override
  Future<bool?> initialize({
    required InitializationSettings settings,
    DidReceiveNotificationResponseCallback? onDidReceiveNotificationResponse,
    DidReceiveBackgroundNotificationResponseCallback? onDidReceiveBackgroundNotificationResponse,
  }) async {
    platforms = settings;
    tapped = onDidReceiveNotificationResponse!;
    return true;
  }

  @override
  Future<NotificationAppLaunchDetails?> getNotificationAppLaunchDetails() async => null;

  @override
  Future<void> show({required int id, String? title, String? body, NotificationDetails? notificationDetails, String? payload}) async {
    shown = notificationDetails;
    session = payload;
  }
}

class _Client extends BridgeClient {
  _Client()
    : super(
        HostConfig(
          name: 'fixture',
          urls: ['ws://pc.example:7860/acp'],
          token: 'device-token',
          deviceId: 'fixture',
          deviceName: 'fixture',
        ),
      ) {
    status = ConnStatus.online;
  }

  final prompts = <List<dynamic>>[];
  final states = <Map<String, dynamic>>[];
  final reads = <Map<String, dynamic>>[];

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    if (method == 'session/prompt') prompts.add(params!['prompt'] as List);
    if (method == '_codeaw/fs/read') {
      reads.add(params!);
      return {'text': '<svg viewBox="0 0 128 32"><rect width="128" height="32"/></svg>'};
    }
    return <String, dynamic>{};
  }

  @override
  void notify(String method, [Map<String, dynamic>? params]) {
    if (method == '_codeaw/client/state') states.add(params!);
  }
}

Map<String, dynamic> _event(Map<String, dynamic> event) => {'sessionId': 'claude:one', 'event': event};

Map<String, dynamic> _card(String id, Map<String, dynamic> card) => _event({'type': 'card', 'cardId': id, 'card': card});

Map<String, dynamic> _replies(String id, List<String> replies) => _card(id, {'kind': 'replies', 'replies': replies});

void _say(Timeline t, String type, String mid, String text, {String? promptId, String? turnId}) {
  t.apply('session/update', {
    'update': {
      'sessionUpdate': type,
      'content': {'type': 'text', 'text': text},
      '_meta': {
        'codeaw': {'mid': mid, 'promptId': ?promptId, 'turnPromptId': ?turnId},
      },
    },
  });
}

/// A whole turn: it starts running and ends, which adds its summary item.
void _turn(Timeline t, String promptId, int startedAt, void Function() during) {
  t.apply('_codeaw/event', _event({'type': 'state', 'state': 'running', 'queued': 0, 'turnStartedAt': startedAt, 'turnPromptId': promptId}));
  during();
  t.apply('_codeaw/event', _event({
    'type': 'state', 'state': 'idle', 'queued': 0, 'stopReason': 'end_turn',
    'completedTurn': {'promptId': promptId, 'startedAt': startedAt, 'endedAt': startedAt + 1000},
  }));
}

void main() {
  test('keeps a card once, in place, through replay and the saved history', () {
    final t = Timeline();
    final files = {
      'kind': 'files',
      'title': 'Results',
      'files': [
        {'path': r'C:\out\chart.png', 'name': 'chart.png', 'size': 2048, 'mimeType': 'image/png', 'caption': 'Latency'},
      ],
    };
    _say(t, 'agent_message_chunk', 'a1', 'Here is the chart.');
    t.apply('_codeaw/event', _card('k_1', files));
    // A reconnect can deliver the same entry again.
    t.apply('_codeaw/event', _card('k_1', files));
    _say(t, 'agent_message_chunk', 'a2', 'Anything else?');
    t.apply('_codeaw/event', _card('k_2', {'kind': 'hologram', 'beam': true}));
    t.flush();

    expect(t.items.map((item) => item.key), ['agent_message_chunk:a1', 'card:k_1', 'agent_message_chunk:a2', 'card:k_2']);
    final card = t.items.whereType<CardItem>().first;
    expect(card.kind, 'files');
    expect(card.inline, isTrue);
    expect(card.files.single['caption'], 'Latency');
    expect(card.replies, isEmpty);
    // A kind from a newer bridge is kept, and shown as nothing.
    expect(t.items.whereType<CardItem>().last.files, isEmpty);

    final restored = Timeline.fromSnapshot(t.toSnapshot());
    expect(restored.debugSnapshot(), t.debugSnapshot());
    expect(restored.items.whereType<CardItem>().first.card, files);
  });

  test('offers quick replies only until the user answers or another turn ends', () {
    final t = Timeline();
    expect(t.suggestedReplies, isEmpty);
    _say(t, 'user_message_chunk', 'u-p1', 'Fix the bug', promptId: 'p1');
    _turn(t, 'p1', 1000, () {
      t.apply('_codeaw/event', _replies('k_1', ['Yes, commit it', 'Run the tests first', '']));
      _say(t, 'agent_message_chunk', 'a1', 'Done. Commit?');
    });
    expect(t.suggestedReplies, ['Yes, commit it', 'Run the tests first']);
    final card = t.items.whereType<CardItem>().single;
    expect(card.inline, isFalse);

    // A background task's result is delivered as a user-role message; it is not an answer.
    _say(t, 'user_message_chunk', 'n1', '<task-notification><task-id>t</task-id><status>completed</status></task-notification>');
    expect(t.suggestedReplies, hasLength(2));

    // The turn it starts is.
    _turn(t, 'auto', 5000, () => _say(t, 'agent_message_chunk', 'a2', 'The background job finished.'));
    expect(t.suggestedReplies, isEmpty);

    final answered = Timeline();
    _turn(answered, 'p1', 1000, () => answered.apply('_codeaw/event', _replies('k_1', ['Yes'])));
    expect(answered.suggestedReplies, ['Yes']);
    // The local echo of a tapped reply counts at once, before the bridge confirms it.
    answered.addPendingPrompt('p2', [
      {'type': 'text', 'text': 'Yes'},
    ]);
    expect(answered.suggestedReplies, isEmpty);

    // A newer offer replaces an older one.
    final twice = Timeline();
    _turn(twice, 'p1', 1000, () {
      twice.apply('_codeaw/event', _replies('k_1', ['Old']));
      twice.apply('_codeaw/event', _replies('k_2', ['New']));
    });
    expect(twice.suggestedReplies, ['New']);
  });

  testWidgets('shows files with a preview from the bridge and opens them in the file viewer', (tester) async {
    final client = _Client();
    final controller = SessionController(client, 'claude:one', cwd: r'C:\work');
    final opened = <String>[];
    final router = GoRouter(
      routes: [
        GoRoute(
          path: '/',
          builder: (_, _) => Scaffold(
            body: ListenableBuilder(
              listenable: controller.timeline,
              builder: (context, _) => ListView(
                children: [
                  for (final item in chatTimelineLayout(controller).items)
                    TimelineItemView(key: ValueKey(item.key), item: item, controller: controller, isLast: false),
                ],
              ),
            ),
          ),
        ),
        GoRoute(
          path: '/file',
          builder: (_, state) {
            opened.add(state.uri.queryParameters['path']!);
            return const Scaffold(body: Text('file viewer'));
          },
        ),
      ],
    );
    addTearDown(router.dispose);
    addTearDown(controller.dispose);
    addTearDown(client.dispose);
    await tester.pumpWidget(MaterialApp.router(routerConfig: router));

    controller.timeline.apply('_codeaw/event', _card('k_1', {
      'kind': 'files',
      'title': 'Results',
      'files': [
        {'path': r'C:\out\我的 chart #1.png', 'name': '我的 chart #1.png', 'size': 2048, 'mimeType': 'image/png', 'caption': 'Latency'},
        {'path': r'C:\out\report.pdf', 'name': 'report.pdf', 'size': 5 * 1024 * 1024, 'mimeType': 'application/pdf'},
        {'path': r'C:\out\logo.svg', 'name': 'logo.svg', 'size': 12, 'mimeType': 'image/svg+xml'},
      ],
    }));
    controller.timeline.apply('_codeaw/event', _replies('k_2', ['Looks good']));
    controller.timeline.apply('_codeaw/event', _card('k_3', {'kind': 'notice', 'title': 'CI', 'message': 'Build finished', 'urgent': true}));
    controller.timeline.flush();
    await tester.pump();

    expect(find.text('Results'), findsOneWidget);
    expect(find.text('我的 chart #1.png'), findsOneWidget);
    expect(find.text('2.0 KB · Latency'), findsOneWidget);
    expect(find.text('report.pdf'), findsOneWidget);
    expect(find.text('5.0 MB'), findsOneWidget);
    // Raster images keep their authenticated URL and exact path.
    final preview = tester.widget<Image>(find.byType(Image)).image as NetworkImage;
    expect(Uri.parse(preview.url).path, '/api/fs/raw');
    expect(Uri.parse(preview.url).queryParameters['path'], r'C:\out\我的 chart #1.png');
    expect(Uri.parse(preview.url).host, 'pc.example');
    expect(preview.headers, client.authHeaders);
    // Quick replies are not part of the conversation; the notice is.
    expect(find.text('Looks good'), findsNothing);
    expect(find.textContaining('Build finished', findRichText: true), findsOneWidget);
    expect(find.byIcon(Icons.notification_important_outlined), findsOneWidget);
    expect(tester.takeException(), isNull);

    await tester.tap(find.text('report.pdf'));
    await tester.pumpAndSettle();
    expect(opened, [r'C:\out\report.pdf']);
    expect(find.text('file viewer'), findsOneWidget);
  });

  testWidgets('inline SVG respects data saver and size limits, reads once across rebuilds', (tester) async {
    final client = _Client();
    final controller = SessionController(client, 'claude:one');
    final state = AppState(HostStore(), openSession: (_) {})..client = client;
    addTearDown(state.dispose);
    addTearDown(controller.dispose);
    final item = CardItem('card:svg', 'svg', {
      'kind': 'files',
      'files': [
        {'path': '/out/chart #1.svg', 'size': 100, 'mimeType': 'image/svg+xml'},
        {'path': '/out/large.svg', 'size': 1000000, 'mimeType': 'image/svg+xml'},
      ],
    });
    Future<void> show(DataSaverMode mode) async {
      state.dataSaverMode = mode;
      await tester.pumpWidget(AppScope(
        state: state,
        child: MaterialApp(home: Scaffold(body: AgentCardView(item, controller: controller))),
      ));
      await tester.pump();
    }

    await show(DataSaverMode.on);
    expect(client.reads, isEmpty);
    expect(find.text('chart #1.svg'), findsOneWidget);
    await show(DataSaverMode.off);
    await show(DataSaverMode.off);
    expect(client.reads.single, {'path': '/out/chart #1.svg', 'maxBytes': 65536});
    expect(find.byType(SvgPicture), findsOneWidget);
    expect(find.text('large.svg'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('places scoped file groups above, between, and below streamed reply text', (tester) async {
    final client = _Client();
    final c = SessionController(client, 'claude:one');
    addTearDown(c.dispose);
    addTearDown(client.dispose);
    final t = c.timeline;
    void file(String id, String name, [String turn = 'p1']) => t.apply('_codeaw/event', _card(id, {
      'kind': 'files', 'turnPromptId': turn,
      'files': [{'path': 'C:/out/$name', 'name': name}],
    }));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: ListenableBuilder(
      listenable: t,
      builder: (context, _) {
        final layout = chatTimelineLayout(c);
        return ListView(children: [
          for (final item in layout.items) TimelineItemView(
            key: ValueKey(item.key), item: item, files: layout.files[item] ?? const [], controller: c, isLast: true,
          ),
        ]);
      },
    ))));
    t.apply('_codeaw/event', _event({'type': 'state', 'state': 'running', 'queued': 0, 'turnStartedAt': 1000, 'turnPromptId': 'p1'}));
    file('k_top', 'top.txt');
    file('k_middle', 'middle.txt');
    file('k_bottom', 'bottom.txt');
    _say(t, 'agent_message_chunk', 'a1', '<codeaw-files id="k_top">\n\nFirst paragraph', turnId: 'p1');
    _say(t, 'agent_message_chunk', 'a2', 'Second paragraph\n\n<codeaw-files id=k_mid', turnId: 'p1');
    t.flush();
    await tester.pump();
    final second = find.text('Second paragraph', findRichText: true);
    double y(Finder finder) => tester.getTopLeft(finder).dy;
    expect(y(second), lessThan(y(find.text('middle.txt'))));

    _say(t, 'agent_message_chunk', 'a2', 'dle />\n\nLast paragraph\n\n<codeaw-files id=k_middle>', turnId: 'p1');
    t.flush();
    await tester.pump();
    final first = find.text('First paragraph', findRichText: true);
    final last = find.text('Last paragraph', findRichText: true);
    expect(y(find.text('top.txt')), lessThan(y(first)));
    expect(y(second), lessThan(y(find.text('middle.txt'))));
    expect(y(find.text('middle.txt')), lessThan(y(last)));
    expect(y(last), lessThan(y(find.text('bottom.txt'))));
    expect(find.text('middle.txt'), findsOneWidget);
    expect(find.textContaining('codeaw-files', findRichText: true), findsNothing);

    // Cache and replay keep the association, and other turns cannot claim a card.
    final snapshot = Timeline.fromSnapshot(t.toSnapshot());
    t.replaceWith(snapshot);
    _say(t, 'agent_message_chunk', 'a3', '<codeaw-files id=k_bottom>', turnId: 'p2');
    t.flush();
    await tester.pump();
    expect(y(last), lessThan(y(find.text('bottom.txt'))));
    expect(find.text('bottom.txt'), findsOneWidget);
  });

  test('does not place cards at examples in code or claim cards without a matching turn', () {
    final c = SessionController(_Client(), 'claude:one');
    addTearDown(c.dispose);
    addTearDown(c.client.dispose);
    final t = c.timeline;
    t.apply('_codeaw/event', _card('k_example', {'kind': 'files', 'turnPromptId': 'p1'}));
    t.apply('_codeaw/event', _card('k_orphan', {'kind': 'files', 'turnPromptId': 'orphan'}));
    _say(t, 'agent_message_chunk', 'a1', '```html\n<codeaw-files id=k_example>\n```\n\n    <codeaw-files id=k_example>', turnId: 'p1');
    _say(t, 'agent_message_chunk', 'a2', 'Done', turnId: 'p1');
    t.flush();
    final layout = chatTimelineLayout(c);
    expect(layout.files.keys.single.mid, 'a2');
    expect(layout.files.values.single.single.cardId, 'k_example');
    expect(layout.items.whereType<CardItem>().single.cardId, 'k_orphan');
  });

  testWidgets('opens a linked ACP conversation from its card', (tester) async {
    final c = SessionController(_Client(), 'claude:one');
    addTearDown(c.dispose);
    addTearDown(c.client.dispose);
    final router = GoRouter(routes: [
      GoRoute(path: '/', builder: (_, _) => Scaffold(body: AgentCardView(
        CardItem('card:k_1', 'k_1', {'kind': 'conversation', 'sessionId': 'codex:target', 'title': 'Codex'}),
        controller: c,
      ))),
      GoRoute(path: '/session', builder: (_, state) => Scaffold(body: Text(state.uri.queryParameters['id']!))),
    ]);
    addTearDown(router.dispose);
    await tester.pumpWidget(MaterialApp.router(routerConfig: router));
    await tester.tap(find.text('Codex'));
    await tester.pumpAndSettle();
    expect(find.text('codex:target'), findsOneWidget);
  });

  testWidgets('shows the target task in a delegated permission confirmation', (tester) async {
    final c = SessionController(_Client(), 'claude:one');
    addTearDown(c.dispose);
    addTearDown(c.client.dispose);
    final t = c.timeline;
    t.apply('_codeaw/event', _event({
      'type': 'permission_request', 'requestId': 'r_grant', 'options': [],
      'toolCall': {
        'title': '讓主 Agent 逐筆審查工具，只限一回合',
        '_meta': {'codeaw': {'mcpConfirmation': true}},
        'content': [{'type': 'content', 'content': {'type': 'text', 'text': '目標：Fake（fake:target）\n\nReview the changes'}}],
      },
    }));
    t.flush();
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: PermissionCard(t.items.whereType<PermissionItem>().single, controller: c))));
    expect(find.textContaining('逐筆審查工具'), findsOneWidget);
    expect(find.textContaining('Review the changes'), findsNothing);
    await tester.tap(find.text('檢視授權內容'));
    await tester.pumpAndSettle();
    expect(find.textContaining('fake:target'), findsOneWidget);
    expect(find.textContaining('Review the changes'), findsOneWidget);
  });

  testWidgets('shows exact remote PTY input before approval without requiring expansion', (tester) async {
    final c = SessionController(_Client(), 'codex:one');
    addTearDown(c.dispose);
    addTearDown(c.client.dispose);
    final t = c.timeline;
    t.apply('_codeaw/event', _event({
      'type': 'permission_request', 'requestId': 'r_pty', 'options': [],
      'toolCall': {
        'title': '遠端終端 · worker · terminal_write',
        '_meta': {'codeaw': {'mcpConfirmation': true, 'terminalConfirmation': true}},
        'content': [{'type': 'content', 'content': {'type': 'text', 'text': r'{"data":"hostname\r"}'}}],
      },
    }));
    t.flush();
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: PermissionCard(t.items.whereType<PermissionItem>().single, controller: c))));
    expect(find.textContaining(r'hostname\r'), findsOneWidget);
  });

  testWidgets('sends a quick reply on tap and withdraws the offer', (tester) async {
    final client = _Client();
    final controller = SessionController(client, 'claude:one');
    addTearDown(controller.dispose);
    addTearDown(client.dispose);
    final timeline = controller.timeline;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: ListenableBuilder(
          listenable: Listenable.merge([controller, timeline]),
          builder: (context, _) => SuggestedReplies(controller: controller),
        ),
      ),
    ));
    expect(find.byType(InkWell), findsNothing);

    // Offered during the turn, shown once it has ended.
    timeline.apply('_codeaw/event', _event({'type': 'state', 'state': 'running', 'queued': 0, 'turnStartedAt': 1000, 'turnPromptId': 'p1'}));
    timeline.apply('_codeaw/event', _replies('k_1', ['好，提交', '先跑測試']));
    timeline.flush();
    await tester.pump();
    expect(find.text('好，提交'), findsNothing);
    timeline.apply('_codeaw/event', _event({
      'type': 'state', 'state': 'idle', 'queued': 0, 'stopReason': 'end_turn',
      'completedTurn': {'promptId': 'p1', 'startedAt': 1000, 'endedAt': 2000},
    }));
    timeline.flush();
    await tester.pump();
    expect(find.text('好，提交'), findsOneWidget);
    expect(find.text('先跑測試'), findsOneWidget);

    await tester.tap(find.text('先跑測試'));
    await tester.pump();
    expect(client.prompts, [
      [
        {'type': 'text', 'text': '先跑測試'},
      ],
    ]);
    expect(find.text('好，提交'), findsNothing);
    expect(timeline.items.whereType<MessageItem>().single.text, '先跑測試');
    await tester.pump(const Duration(seconds: 1));
  });

  test('background desktop notices use platform settings and reopen their conversation', () async {
    final client = _Client();
    addTearDown(client.dispose);
    final plugin = _Notifications();
    final opened = <String>[];
    final notifier = LocalNotifier(opened.add, plugin: plugin)..foreground = false;
    addTearDown(notifier.dispose);
    await notifier.init();
    expect(plugin.platforms.windows?.appUserModelId, 'tw.codeaw.Desktop');
    expect(plugin.platforms.linux, isNotNull);
    expect(plugin.platforms.macOS, isNotNull);
    notifier.watch(client, (id) => id, (_) => null);
    expect(client.onNotice!({'sessionId': 'fake:one', 'message': 'Test'}), isTrue);
    expect(plugin.shown?.windows, isNotNull);
    expect(plugin.session, 'fake:one');
    plugin.tapped(NotificationResponse(
      notificationResponseType: NotificationResponseType.selectedNotification,
      payload: plugin.session,
    ));
    expect(opened, ['fake:one']);
    final bridgeId = 'b_${'a' * 32}';
    client.host = client.host.withUrls(client.host.urls, bridgeId: bridgeId);
    notifier.onOpenBridgeSession = (owner, session) => opened.add('$owner/$session');
    client.onNotice!({'sessionId': 'fake:one', 'message': 'Test'});
    expect(plugin.session, '$bridgeId/fake:one');
    plugin.tapped(NotificationResponse(
      notificationResponseType: NotificationResponseType.selectedNotification,
      payload: plugin.session,
    ));
    expect(opened, ['fake:one', '$bridgeId/fake:one']);
  });

  test('shows an agent notice in the app, and reports whether it could', () {
    final client = _Client();
    addTearDown(client.dispose);
    final notifier = LocalNotifier((_) {});
    final shown = <(String, String, String)>[];
    notifier.watch(client, (id) => id == 'claude' ? 'Claude Code' : id, (_) => null);
    final notice = {'sessionId': 'claude:one', 'agentId': 'claude', 'message': 'Deploy needs you'};

    // Nothing can show it yet: the bridge must fall back to a push.
    expect(client.onNotice!(notice), isFalse);
    notifier.onForegroundNotice = (id, title, body) => shown.add((id, title, body));
    expect(client.onNotice!(notice), isTrue);
    expect(client.onNotice!({...notice, 'title': 'CI', 'agentName': 'Claude'}), isTrue);
    expect(shown, [('claude:one', 'Claude Code 有訊息給你', 'Deploy needs you'), ('claude:one', 'CI', 'Deploy needs you')]);
    expect(client.onNotice!({'sessionId': 'claude:one', 'message': ''}), isFalse);
    expect(client.onNotice!({'message': 'no chat'}), isFalse);
    // In the background without notification support (a browser tab) it is not shown.
    notifier.foreground = false;
    expect(client.onNotice!(notice), isFalse);
    expect(shown, hasLength(2));

    notifier.unwatch();
    expect(client.onNotice, isNull);
  });

  test('tells the bridge which chat is on screen, also after reconnecting', () {
    final client = _Client();
    addTearDown(client.dispose);
    client.setForeground(true, activeSessionId: 'claude:one');
    client.setForeground(true);
    client.setForeground(false, activeSessionId: 'claude:two');
    expect(client.states, [
      {'foreground': true, 'activeSessionId': 'claude:one', 'notices': true},
      {'foreground': true, 'notices': true},
      {'foreground': false, 'activeSessionId': 'claude:two', 'notices': true},
    ]);
  });
}
