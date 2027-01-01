/// The Memory Center against answers recorded from a real bridge (see
/// bridge/scripts/make-memory-fixture.mts). With CODEAW_SCREENSHOTS=1 it also writes PNGs.
library;

import 'dart:convert';
import 'dart:io';

import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/memory_api.dart';
import 'package:codeaw/data/models.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/sessions_model.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/main.dart';
import 'package:codeaw/ui/chat/agent_cards.dart';
import 'package:codeaw/ui/chat/composer.dart';
import 'package:codeaw/ui/chat/items.dart';
import 'package:codeaw/ui/common/app_theme.dart';
import 'package:codeaw/ui/memory/memory_item_page.dart';
import 'package:codeaw/ui/memory/memory_page.dart';
import 'package:codeaw/ui/memory/memory_settings.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

final _fixture = jsonDecode(File('test/fixtures/memory_center.json').readAsStringSync()) as Map<String, dynamic>;
final _ids = (_fixture['ids'] as Map).cast<String, String>();
final _shots = Platform.environment['CODEAW_SCREENSHOTS'] == '1';

/// Moves the recorded times to now, so that ages read the same on any day.
Object? _now(Object? v) {
  final shift = DateTime.now().millisecondsSinceEpoch - (_fixture['capturedAt'] as int);
  if (v is int && v > 1600000000000) return v + shift;
  if (v is List) return [for (final x in v) _now(x)];
  if (v is Map) return <String, dynamic>{for (final e in v.entries) '${e.key}': _now(e.value)};
  return v;
}

class _Client extends BridgeClient {
  _Client() : super(HostConfig(name: 'my-pc', urls: ['ws://pc.example:7860/acp'], token: 't', deviceId: 'd', deviceName: 'Phone', bridgeId: 'b_${'0' * 32}')) {
    status = ConnStatus.online;
    supportsMemory = true;
    supportsProjectless = true;
    agents = [for (final (id, name) in [('claude', 'Claude Code'), ('codex', 'Codex'), ('hermes', 'Hermes')]) AgentInfo(id: id, name: name, status: 'ready')];
  }

  final calls = <(String, Map<String, dynamic>)>[];
  final errors = <String, Object>{};
  final replies = <String, Map<String, dynamic>>{};
  Iterable<Map<String, dynamic>> of(String method) => calls.where((c) => c.$1 == method).map((c) => c.$2);

  @override
  void start() {}
  @override
  void notify(String method, [Map<String, dynamic>? params]) {}

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    final p = params ?? {}, name = method.replaceFirst('_codeaw/memory/', '');
    calls.add((name, p));
    if (errors[name] case final error?) throw error;
    if (replies[name] case final reply?) return reply;
    final recorded = _fixture['replies'] as Map;
    final key = switch (name) {
      'list' => 'list:${p['view']}',
      'read' when p['view'] == 'history' => 'read:history',
      'read' => '${p['id']}'.contains('conv:') ? 'read:conversation' : '${p['id']}'.contains('nat:') ? 'read:native' : 'read:memory',
      'policy' || 'settings' => 'status',
      _ => name,
    };
    return _now(recorded[key] ?? <String, dynamic>{});
  }
}

class _App {
  _App() {
    state = AppState(HostStore(), openSession: (_) {})
      ..host = client.host
      ..client = client
      ..loaded = true
      ..hub = SessionHub(client)
      ..sessions = SessionsModel(client)
      ..memory = MemoryApi(client);
  }
  final client = _Client();
  late final AppState state;
  late GoRouter router;

  Future<void> open(WidgetTester tester, String route, {Size size = const Size(411, 890), Brightness brightness = Brightness.light, Widget? home}) async {
    tester.view.physicalSize = size * 2;
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);
    tester.platformDispatcher.localeTestValue = const Locale('zh', 'TW');
    addTearDown(tester.platformDispatcher.clearLocaleTestValue);
    await state.memory!.refresh();
    router = GoRouter(initialLocation: route, routes: [
      GoRoute(path: '/', builder: (_, _) => home ?? const Text('home')),
      GoRoute(path: '/memory', builder: (_, s) => MemoryCenterPage(key: ValueKey('${s.uri}'), tab: s.uri.queryParameters['tab'], query: s.uri.queryParameters['q'])),
      GoRoute(path: '/memory/item', builder: (_, s) => MemoryItemPage(key: ValueKey('${s.uri}'), id: s.uri.queryParameters['id']!)),
      GoRoute(path: '/memory/manage', builder: (_, s) => MemoryManagePage(key: ValueKey('${s.uri}'), section: s.uri.queryParameters['section']!)),
      GoRoute(path: '/session', builder: (_, s) => Text('chat ${s.uri.queryParameters['id']}')),
      GoRoute(path: '/subbridges', builder: (_, _) => const Text('links')),
    ]);
    final theme = _shots ? codeawTheme(brightness, fontFamily: 'Roboto', fontFamilyFallback: const ['NotoSansTC']) : codeawTheme(brightness);
    await tester.pumpWidget(AppScope(state: state, child: MaterialApp.router(debugShowCheckedModeBanner: false, theme: theme, routerConfig: router)));
    await settle(tester);
  }

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 8; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> tap(WidgetTester tester, Finder finder) async {
    await tester.ensureVisible(finder.first);
    await tester.pump();
    await tester.tap(finder.first);
    await settle(tester);
  }
}

Future<void> _shoot(WidgetTester tester, String name) async {
  if (!_shots) return;
  void repaint(RenderObject object) {
    object.markNeedsPaint();
    object.visitChildren(repaint);
  }

  debugDisableShadows = false;
  try {
    tester.binding.renderViews.forEach(repaint);
    await tester.pump();
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('screenshots/$name.png'));
  } finally {
    debugDisableShadows = true;
  }
}

void main() {
  setUpAll(() async {
    if (!_shots) return;
    Future<void> font(String family, List<String> files) async {
      final loader = FontLoader(family);
      for (final f in files) {
        if (File(f).existsSync()) loader.addFont(Future.value(ByteData.sublistView(File(f).readAsBytesSync())));
      }
      await loader.load();
    }
    final sdk = '${Platform.environment['FLUTTER_ROOT'] ?? 'C:/flutter'}/bin/cache/artifacts/material_fonts';
    await font('Roboto', ['$sdk/roboto-regular.ttf', '$sdk/roboto-medium.ttf', '$sdk/roboto-bold.ttf']);
    await font('MaterialIcons', ['$sdk/materialicons-regular.otf']);
    await font('monospace', ['C:/Windows/Fonts/consola.ttf']);
    await font('NotoSansTC', ['C:/Windows/Fonts/NotoSansTC-VF.ttf']);
  });

  testWidgets('searches everything, filters and opens a result', (tester) async {
    final app = _App();
    await app.open(tester, '/memory');
    expect(find.text('YABus iOS 推播'), findsWidgets);
    expect(app.client.of('list').first['view'], 'conversations');
    await tester.enterText(find.byType(TextField).first, '推播');
    await tester.pump(const Duration(milliseconds: 400));
    await app.settle(tester);
    expect(app.client.of('search').last['query'], '推播');
    expect(find.text('office-pc'), findsWidgets);
    await _shoot(tester, 'memory-search');
    await app.tap(tester, find.text('Agent'));
    await app.tap(tester, find.widgetWithText(MenuItemButton, 'Codex'));
    expect(app.client.of('search').last['agent'], 'codex');
    await app.tap(tester, find.text('推播直接用 APNs，不經過 FCM'));
    expect(find.byType(MemoryItemPage), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('says why there is nothing to show', (tester) async {
    final app = _App();
    app.client.replies['search'] = {'results': [], 'bridges': [{'bridgeId': 'b', 'bridge': 'office-pc', 'status': 'did not answer in time'}]};
    await app.open(tester, '/memory?q=nothing');
    expect(find.text('找不到「nothing」'), findsOneWidget);
    expect(find.text('office-pc 沒有回應，結果不含那台電腦'), findsOneWidget);
    app.client.errors['search'] = RpcError(-32603, 'boom');
    await app.open(tester, '/memory?q=else');
    expect(find.text('boom'), findsOneWidget);
    app.client.errors.clear();
    app.client.replies.clear();
    await app.tap(tester, find.text('重試'));
    expect(find.text('YABus iOS 推播'), findsWidgets);

    final offline = _App();
    offline.client.status = ConnStatus.offline;
    offline.client.supportsMemory = false;
    await offline.open(tester, '/memory');
    expect(find.text('尚未連上電腦'), findsOneWidget);
    offline.client.status = ConnStatus.online;
    await offline.open(tester, '/memory?tab=search');
    expect(find.text('這台電腦還沒有記憶中心'), findsOneWidget);
  });

  testWidgets('shows a memory with its versions and restores one', (tester) async {
    final app = _App();
    await app.open(tester, '/memory/item?id=${_ids['memory']}');
    await _shoot(tester, 'memory-item');
    await tester.scrollUntilVisible(find.text('版本紀錄'), 200, scrollable: find.byType(Scrollable).first);
    await app.tap(tester, find.text('第 1 版'));
    await app.tap(tester, find.text('還原這一版'));
    expect(app.client.of('revert').single, {'id': _ids['memory'], 'revision': 1});
    expect(find.textContaining('讀取內容', skipOffstage: false), findsWidgets);
    await app.tap(tester, find.byIcon(Icons.edit_outlined));
    app.client.errors['write'] = RpcError(-32602, 'x', {'memory': 'conflict', 'current': {'title': 'T', 'body': '別人的新版', 'revision': 9, 'author': {'agent': 'codex'}}});
    await app.tap(tester, find.text('儲存'));
    expect(find.text('Codex 剛改過這則記憶', skipOffstage: false), findsOneWidget);
    app.client.errors.clear();
    await app.tap(tester, find.text('以我的為準'));
    expect(app.client.of('write').last['expectedRevision'], 9);
    expect(tester.takeException(), isNull);
  });

  testWidgets('opens the original chat and hands it to another agent', (tester) async {
    final app = _App();
    await app.open(tester, '/memory/item?id=${Uri.encodeQueryComponent(_ids['conversation']!)}');
    expect(find.text('幫 YABus 做 iOS 推播通知'), findsWidgets);
    await _shoot(tester, 'memory-conversation');
    await app.tap(tester, find.text('交給其他 Agent 接手'));
    app.client.replies['session/new'] = {'sessionId': 'codex:new'};
    await app.tap(tester, find.widgetWithText(ListTile, 'Codex'));
    expect(app.client.of('session/new').single['_meta'], {'codeaw': {'agentId': 'codex'}});
    final chat = app.state.hub!.open('codex:new');
    expect(chat.draft, contains('接手「YABus iOS 推播」'));
    expect(chat.memories.single.baseRef, _ids['conversation']);
    expect(find.text('chat codex:new'), findsOneWidget);
    app.router.pop();
    await app.settle(tester);
    await app.tap(tester, find.text('開啟原對話'));
    expect(find.textContaining('chat claude:'), findsOneWidget);
  });

  testWidgets('answers suggestions', (tester) async {
    final app = _App();
    await app.open(tester, '/memory?tab=review');
    expect(find.textContaining('想刪除這則記憶'), findsOneWidget);
    await _shoot(tester, 'memory-review');
    await app.tap(tester, find.text('接受'));
    expect(app.client.of('review').single['accept'], true);
    app.client.replies['proposals'] = {'proposals': []};
    app.client.replies['review'] = {};
    await app.state.memory!.change('review');
    await app.settle(tester);
    expect(find.text('沒有待審核的項目'), findsOneWidget);
  });

  testWidgets('manages sharing, computers and the rest', (tester) async {
    final app = _App();
    await app.open(tester, '/memory?tab=shared');
    await _shoot(tester, 'memory-shared');
    await app.open(tester, '/memory?tab=agents');
    await _shoot(tester, 'memory-agents');
    await app.open(tester, '/memory?tab=manage');
    await _shoot(tester, 'memory-manage');
    await app.open(tester, '/memory/manage?section=sharing');
    await _shoot(tester, 'memory-sharing');
    await app.tap(tester, find.text('全部共享'));
    expect(app.client.of('policy'), isEmpty, reason: 'full sharing is confirmed first');
    await app.tap(tester, find.widgetWithText(FilledButton, '全部共享'));
    expect((app.client.of('policy').single['policy'] as Map)['preset'], 'full');
    await tester.scrollUntilVisible(find.text('新增例外'), 200, scrollable: find.byType(Scrollable).first);
    await app.tap(tester, find.text('新增例外'));
    await app.tap(tester, find.widgetWithText(FilledButton, '加入'));
    final rule = ((app.client.of('policy').last['policy'] as Map)['rules'] as List).single as Map;
    expect(rule['expires'], greaterThan(DateTime.now().millisecondsSinceEpoch));
    for (final section in ['recall', 'sources', 'bridges', 'index', 'backup', 'access']) {
      await app.open(tester, '/memory/manage?section=$section');
      await _shoot(tester, 'memory-$section');
      expect(tester.takeException(), isNull, reason: section);
    }
    await app.open(tester, '/memory/manage?section=bridges');
    await app.tap(tester, find.text('允許 office-pc 查詢這台電腦'));
    expect((app.client.of('policy').last['policy'] as Map)['bridges'], isEmpty);
    // A grant that is not in effect says so, and allowing a computer makes it count.
    for (final preset in ['agents', 'project']) {
      final status = _now((_fixture['replies'] as Map)['status']) as Map<String, dynamic>;
      (status['policy'] as Map)['preset'] = preset;
      app.client.replies['status'] = status;
      await app.open(tester, '/memory/manage?section=bridges');
      expect(find.text('目前沒有生效'), findsOneWidget, reason: preset);
      await app.tap(tester, find.text('改成「信任的電腦」'));
      expect((app.client.of('policy').last['policy'] as Map)['preset'], 'trusted');
    }
  });

  testWidgets('fits narrow phones, large text and wide windows', (tester) async {
    for (final (size, scale) in [(const Size(320, 640), 1.4), (const Size(1280, 800), 1.0)]) {
      tester.platformDispatcher.textScaleFactorTestValue = scale;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      final app = _App();
      for (final route in ['/memory?q=x', '/memory?tab=shared', '/memory?tab=review', '/memory?tab=manage', '/memory/item?id=${_ids['memory']}', '/memory/item?id=${Uri.encodeQueryComponent(_ids['conversation']!)}',
        for (final s in ['sharing', 'recall', 'sources', 'bridges', 'index', 'backup', 'access']) '/memory/manage?section=$s']) {
        await app.open(tester, route, size: size);
        expect(tester.takeException(), isNull, reason: '$route at $size');
      }
      if (size.width > 1000) {
        await app.open(tester, '/memory?q=x', size: size, brightness: Brightness.dark);
        await _shoot(tester, 'memory-desktop');
      }
    }
  });

  testWidgets('a chat shows what an answer used and saves a message', (tester) async {
    final app = _App();
    final chat = SessionController(app.client, 'claude:1', cwd: '/work');
    final card = CardItem('c', 'c', {'kind': 'memory_use', 'items': [
      {'ref': _ids['memory'], 'title': '推播直接用 APNs，不經過 FCM', 'agent': 'Claude Code', 'kind': 'memory', 'how': 'recall'},
      {'ref': _ids['conversation'], 'title': 'YABus iOS 推播', 'agent': 'Claude Code', 'kind': 'conversation', 'how': 'handoff'},
      {'ref': 'nat:x', 'title': 'only listed', 'agent': 'Codex', 'kind': 'native_memory', 'how': 'search'},
    ]});
    final message = MessageItem('m', MessageRole.agent, 'm')..parts.add({'type': 'text', 'text': '憑證要用 production 環境'});
    await app.open(tester, '/', home: Scaffold(body: Column(children: [
      AgentMessageView(message, streaming: false, controller: chat),
      AgentCardView(card, controller: chat),
    ])));
    expect(find.textContaining('參考了 2 項記憶'), findsOneWidget);
    await app.tap(tester, find.textContaining('參考了 2 項記憶'));
    expect(find.textContaining('自動提供'), findsOneWidget);
    await _shoot(tester, 'memory-used');
    await app.tap(tester, find.text('YABus iOS 推播'));
    expect(find.byType(MemoryItemPage), findsOneWidget);
    app.router.pop();
    await app.settle(tester);
    await tester.longPress(find.textContaining('憑證要用'));
    await app.settle(tester);
    // The selection toolbar keeps what does not fit behind its last button.
    if (find.text('存成記憶').hitTestable().evaluate().isEmpty) {
      await tester.tap(find.byIcon(Icons.more_vert));
      await app.settle(tester);
    }
    await app.tap(tester, find.text('存成記憶'));
    app.client.replies['write'] = {'memory': {'id': 'mem_1'}};
    await app.tap(tester, find.text('儲存'));
    expect(app.client.of('write').last, containsPair('body', '憑證要用 production 環境'));
    expect(app.client.of('write').last['sources'], ['conv:claude:1']);
    chat.dispose();
  });

  testWidgets('attaches chosen memories to the next message only', (tester) async {
    final app = _App();
    final chat = SessionController(app.client, 'claude:1', cwd: '/work')..memories.add(MemoryEntry({'ref': '${_ids['conversation']}#3', 'title': 'Picked', 'kind': 'conversation'}));
    await app.open(tester, '/', home: Scaffold(body: Align(alignment: Alignment.bottomCenter, child: Composer(controller: chat))));
    expect(find.text('Picked'), findsOneWidget);
    await tester.enterText(find.byType(TextField).first, 'go on');
    await tester.pump();
    await app.tap(tester, find.byIcon(Icons.arrow_upward_rounded));
    expect(((app.client.of('session/prompt').single['_meta'] as Map)['codeaw'] as Map)['memoryRefs'], [_ids['conversation']]);
    expect(chat.memories, isEmpty);
    expect(find.text('Picked'), findsNothing);
    chat.dispose();
  });

  test('the app has the Memory Center routes', () {
    final router = createAppRouter(AppState(HostStore(), openSession: (_) {}));
    for (final path in ['/memory', '/memory/item', '/memory/manage']) {
      expect(router.configuration.findMatch(Uri.parse(path)).isError, isFalse, reason: path);
    }
  });
}
