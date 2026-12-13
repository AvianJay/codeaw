import 'dart:async';

import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/ui/chat/execution_options.dart';
import 'package:codeaw/ui/companion/companion_manage.dart';
import 'package:codeaw/ui/companion/companion_page.dart';
import 'package:codeaw/ui/companion/persona_files.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _id = 'companion:home';

class _Client extends BridgeClient {
  _Client()
    : super(HostConfig(name: 'PC', urls: ['ws://localhost/acp'], token: 't', deviceId: 'phone', deviceName: 'phone'));
  final incoming = StreamController<SessionMessage>.broadcast();
  @override
  Stream<SessionMessage> get messages => incoming.stream;
  final saves = <Map<String, dynamic>>[];
  final persona = <String, dynamic>{
    'name': '墨',
    'character': '書店精靈',
    'vibe': '平靜',
    'emoji': '📚',
    'personality': '有耐心',
    'language': '繁體中文',
    'style': '先給結論',
    'petId': null,
  };
  int revision = 0;
  bool legacy = false;
  Map<String, dynamic> get info => {
    'enabled': true,
    'configured': true,
    'provider': 'custom',
    'model': 'chat',
    'baseUrl': 'https://studio.example/v1',
    'homeSessionId': _id,
    if (!legacy) 'personaRevision': 'v$revision',
    'persona': {...persona},
  };

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    if (method == '_codeaw/companion/get') return info;
    if (method == '_codeaw/companion/configure') {
      final settings = params!['settings'] as Map<String, dynamic>;
      saves.add(settings);
      revision++;
      persona.addAll(settings['persona'] as Map<String, dynamic>);
      return info;
    }
    return <String, dynamic>{};
  }

  @override
  void dispose() {
    incoming.close();
    super.dispose();
  }
}

Future<_Client> _open(WidgetTester t, {bool legacy = false, bool chat = false}) async {
  t.view.physicalSize = const Size(390, 844);
  t.view.devicePixelRatio = 1;
  addTearDown(t.view.reset);
  final c = _Client()
    ..legacy = legacy
    ..status = ConnStatus.online
    ..companion = const CompanionBrief(
      enabled: true,
      configured: true,
      agentId: 'companion',
      name: '墨',
      homeSessionId: _id,
    );
  final state = AppState(HostStore(), openSession: (_) {})
    ..host = c.host
    ..client = c
    ..companion = CompanionApi(c)
    ..hub = SessionHub(c)
    ..loaded = true;
  if (chat) state.hub!.adopt(_id, '/work', {});
  addTearDown(state.dispose);
  await t.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        home: chat ? const CompanionPage() : Scaffold(body: CompanionSettingsForm(api: state.companion!)),
      ),
    ),
  );
  await t.pump();
  await t.pump(const Duration(milliseconds: 300));
  return c;
}

void main() {
  testWidgets('opens all three files from settings and saves only edited identity fields', (t) async {
    final c = await _open(t);
    await t.tap(find.text('角色檔案'));
    await t.pumpAndSettle();
    for (final file in PersonaFile.values) {
      expect(find.text(file.filename), findsOneWidget);
    }
    await t.tap(find.text('IDENTITY.md'));
    await t.pumpAndSettle();
    expect(find.textContaining('關於這份檔案'), findsOneWidget);
    expect(find.textContaining('Character：書店精靈', findRichText: true), findsWidgets);
    expect(
      PersonaFile.identity.markdown(c.persona),
      '- **Name:** 墨\n- **Character:** 書店精靈\n- **Vibe:** 平靜\n- **Emoji:** 📚',
    );
    await t.tap(find.byTooltip('編輯'));
    await t.pumpAndSettle();
    final fields = find.byType(TextFormField);
    expect(fields, findsNWidgets(4));
    await t.enterText(fields.first, '');
    await t.tap(find.text('儲存'));
    await t.pump();
    expect(find.text('請填寫名字'), findsOneWidget);
    expect(c.saves, isEmpty);
    await t.enterText(fields.first, '阿墨');
    await t.enterText(fields.last, '');
    await t.tap(find.text('儲存'));
    await t.pumpAndSettle();
    expect(c.saves.single, {
      'personaRevision': 'v0',
      'persona': {'name': '阿墨', 'emoji': ''},
    });
    expect(find.text('阿墨'), findsOneWidget);
    expect(c.persona['style'], '先給結論');
    expect(t.takeException(), isNull);
  });

  testWidgets('chat header refreshes after approval and opens SOUL.md without a trip to settings', (t) async {
    final c = await _open(t, chat: true);
    expect(find.text('墨'), findsOneWidget);
    c.persona['name'] = '米米';
    c.incoming.add(SessionMessage('_codeaw/companion/personaChanged', {}));
    await t.pump();
    await t.pump();
    expect(find.text('米米'), findsOneWidget);
    await t.tap(find.text('米米'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 500));
    await t.tap(find.text('SOUL.md'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 500));
    await t.pump(const Duration(milliseconds: 500));
    expect(find.text('有耐心'), findsOneWidget);
    await t.tap(find.byTooltip('編輯'));
    await t.pump();
    await t.enterText(find.byType(TextFormField), '耐心\n\n- 先聽，再回答。');
    await t.tap(find.text('儲存'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 500));
    expect(c.saves.single, {
      'personaRevision': 'v0',
      'persona': {'personality': '耐心\n\n- 先聽，再回答。'},
    });
    expect(t.takeException(), isNull);
    await t.pumpWidget(const SizedBox());
  });

  testWidgets('refreshes stale settings explicitly and saves STYLE.md against the new revision', (t) async {
    final c = await _open(t);
    c.revision++;
    c.persona['name'] = '新角色';
    c.incoming.add(SessionMessage('_codeaw/companion/personaChanged', {}));
    await t.pumpAndSettle();
    expect(find.text('角色檔案已變更'), findsOneWidget);
    expect(c.saves, isEmpty);
    await t.tap(find.text('重新載入'));
    await t.pumpAndSettle();
    await t.tap(find.text('角色檔案'));
    await t.pumpAndSettle();
    await t.tap(find.text('STYLE.md'));
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('編輯'));
    await t.pump();
    await t.enterText(find.byType(TextFormField).last, '一次只講一件事');
    await t.tap(find.text('儲存'));
    await t.pumpAndSettle();
    expect(c.saves.single, {
      'personaRevision': 'v1',
      'persona': {'style': '一次只講一件事'},
    });
    expect(c.persona['name'], '新角色');
  });

  testWidgets('permission preview identifies every changed field, including removals', (t) async {
    final c = _Client();
    final controller = SessionController(c, _id);
    addTearDown(() {
      controller.dispose();
      c.dispose();
    });
    final request = PendingRequest('session/request_permission', {
      'toolCall': <String, dynamic>{
        'title': '更新所有對話的夥伴角色 · IDENTITY.md、STYLE.md',
        '_meta': {
          'codeaw': {
            'capability': 'companion.persona.update',
            'effects': ['persist'],
          },
        },
        'rawInput': {'name': '墨墨', 'style': '簡短', 'emoji': ''},
      },
    }, CancelToken());
    await t.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PermissionPreview(request: request, controller: controller),
        ),
      ),
    );
    await t.tap(find.textContaining('檢視授權範圍'));
    await t.pumpAndSettle();
    expect(find.textContaining('所有夥伴對話'), findsOneWidget);
    expect(find.textContaining('招牌表情：（清除）'), findsWidgets);
    expect(c.saves, isEmpty);
  });

  testWidgets('preserves the quick fields when paired to an older bridge', (t) async {
    await _open(t, legacy: true);
    expect(find.text('角色檔案'), findsNothing);
    expect(find.text('有耐心'), findsOneWidget);
  });
}
