import 'dart:async';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/companion/companion_manage.dart';
import 'package:codeaw/ui/companion/companion_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const cpa = 'https://example.org/proxy/v8/management';
const apiBase = 'https://example.org/proxy/v1';
const ids = ['provider/llama', 'team/llama'];
const den = 'https://den.example.org';
const denKey = 'tako_fake-key';

class _Client extends BridgeClient {
  _Client()
    : super(
        HostConfig(
          name: 'test',
          urls: ['ws://localhost/acp'],
          token: 'fake',
          deviceId: 'phone',
          deviceName: 'phone',
        ),
      );

  final info = <String, dynamic>{
    'enabled': false,
    'configured': false,
    'provider': 'custom',
    'protocol': 'responses',
    'baseUrl': 'https://api.openai.com/v1',
    'model': 'old-model',
    'cpaEndpoint': cpa,
  };
  final lookups = <Map<String, dynamic>>[];
  final creations = <Map<String, dynamic>>[];
  final writes = <Map<String, dynamic>>[];
  Completer<Map<String, dynamic>>? pending;

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    switch (method) {
      case '_codeaw/companion/get':
        return {...info};
      case '_codeaw/companion/models':
        lookups.add(params!);
        if (pending != null) return pending!.future;
        return <String, dynamic>{'models': ids};
      case '_codeaw/companion/provisionCpa':
        creations.add(params!);
        return <String, dynamic>{
          'provider': 'cpa',
          'baseUrl': apiBase,
          'models': ids,
        };
      case '_codeaw/companion/configure':
        final patch = params!['settings'] as Map<String, dynamic>;
        writes.add(patch);
        info.addAll({...patch, 'configured': true}..remove('apiKey'));
        return {...info};
      default:
        throw StateError(method);
    }
  }
}

Future<_Client> _mount(
  WidgetTester tester, {
  bool settings = false,
  bool legacy = false,
  bool savedAdmin = true,
}) async {
  await tester.binding.setSurfaceSize(const Size(390, 960));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final client = _Client();
  if (legacy) client.info.remove('provider');
  if (!savedAdmin) client.info.remove('cpaEndpoint');
  if (settings) {
    client.info.addAll({
      'enabled': true,
      'configured': true,
      'model': 'saved-override',
    });
  }
  final api = CompanionApi(client)..info = CompanionInfo({...client.info});
  final app = AppState(HostStore(), openSession: (_) {})..companion = api;
  addTearDown(() {
    app.dispose();
    client.dispose();
  });
  await tester.pumpWidget(
    AppScope(
      state: app,
      child: MaterialApp(
        home: TickerMode(
          enabled: false,
          child: settings
              ? Scaffold(body: CompanionSettingsForm(api: api))
              : CompanionSetup(onDone: () {}),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return client;
}

Finder field(String label) => find.byWidgetPredicate(
  (w) => w is TextField && w.decoration?.labelText == label,
);

Future<void> chooseProvider(WidgetTester tester, String name) async {
  await tester.tap(find.text('OpenAI 相容（自訂）').first);
  await tester.pumpAndSettle();
  await tester.tap(find.text(name).last);
  await tester.pumpAndSettle();
}

Future<void> key(WidgetTester tester, String label, String text) async {
  await tester.enterText(field(label), text);
  await tester.testTextInput.receiveAction(TextInputAction.done);
  await tester.pumpAndSettle();
}

Future<void> press(WidgetTester tester, String label) async {
  await tester.ensureVisible(find.text(label));
  await tester.tap(find.text(label));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'Den on first run: auto-discover, search and save the exact prefixed ID',
    (tester) async {
      final client = await _mount(tester);
      await chooseProvider(tester, 'Den');
      await tester.enterText(field('Den 伺服器位址'), den);
      await key(tester, 'Den API key', denKey);
      expect(client.lookups.single, {
        'provider': 'den',
        'baseUrl': den,
        'apiKey': denKey,
        'refresh': false,
      });
      expect(find.text('找到 2 個聊天模型'), findsOneWidget);
      await tester.tap(find.byTooltip('選擇模型'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).last, 'team');
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('provider/llama')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('team/llama')));
      await tester.pumpAndSettle();
      await press(tester, '開始使用');
      expect(client.writes.single, {
        'enabled': true,
        'provider': 'den',
        'baseUrl': den,
        'apiKey': denKey,
        'protocol': 'chat',
        'model': 'team/llama',
      });
    },
  );

  testWidgets(
    'explicit Connected model selection uses a reference, not a pasted device key',
    (tester) async {
      final client = await _mount(tester);
      await chooseProvider(tester, 'Den');
      await tester.enterText(field('Den 伺服器位址'), den);
      await tester.pumpAndSettle();
      await press(tester, '使用已授權的 Connected 模型閘道');
      expect(client.lookups.single['apiKey'], 'connected:gateway');
      await press(tester, '開始使用');
      expect(client.writes.single['apiKey'], 'connected:gateway');
      expect(client.writes.single['protocol'], 'chat');
    },
  );

  testWidgets(
    'CPA reuse is opt-in and saves without admin or model keys in app state',
    (tester) async {
      final client = await _mount(tester);
      await chooseProvider(tester, 'CLIProxyAPI（CPA）');
      expect(client.creations, isEmpty);
      await press(tester, '建立或重用專用金鑰');
      await press(tester, '取消');
      expect(client.creations, isEmpty);
      await press(tester, '建立或重用專用金鑰');
      await press(tester, '確認連接');
      expect(client.creations.single, {'endpoint': cpa, 'confirm': true});
      expect(client.writes, isEmpty);
      await press(tester, '開始使用');
      expect(client.writes.single, {
        'enabled': true,
        'provider': 'cpa',
        'protocol': 'responses',
        'model': ids.first,
        'baseUrl': apiBase,
      });
    },
  );

  testWidgets('one-time management key never enters discovery or settings', (
    tester,
  ) async {
    final client = await _mount(tester, savedAdmin: false);
    await chooseProvider(tester, 'CLIProxyAPI（CPA）');
    await tester.enterText(field('CPA 管理端點'), cpa);
    await key(tester, 'Management Key（僅使用一次）', 'fake-admin');
    expect(client.creations, isEmpty);
    await press(tester, '建立或重用專用金鑰');
    await press(tester, '確認連接');
    expect(client.creations.single, {
      'endpoint': cpa,
      'managementKey': 'fake-admin',
      'confirm': true,
    });
    await tester.tap(find.byTooltip('重新辨識模型'));
    await tester.pumpAndSettle();
    await press(tester, '開始使用');
    expect(client.lookups.single.toString(), isNot(contains('fake-admin')));
    expect(client.writes.single.toString(), isNot(contains('fake-admin')));
  });

  testWidgets('discard a stale response and unsaved key when the URL changes', (
    tester,
  ) async {
    final client = await _mount(tester);
    client.pending = Completer();
    await tester.enterText(field('API 位址'), 'https://first.example');
    await key(tester, 'API key', 'first-fake');
    expect(client.lookups.single['baseUrl'], 'https://first.example');
    await tester.enterText(field('API 位址'), 'https://second.example');
    client.pending!.complete({'models': ids});
    await tester.pumpAndSettle();
    expect(find.byTooltip('選擇模型'), findsNothing);
    expect(
      tester.widget<TextField>(field('API key')).controller!.text,
      isEmpty,
    );
    expect(client.lookups, hasLength(1));
    expect(find.text('old-model'), findsOneWidget);
  });

  testWidgets(
    'saved endpoint discovery preserves manual overrides; no new RPC to legacy bridges',
    (tester) async {
      final client = await _mount(tester, settings: true);
      expect(client.lookups.single.containsKey('apiKey'), false);
      expect(find.text('saved-override'), findsOneWidget);
      expect(find.byTooltip('選擇記憶整理模型'), findsOneWidget);
      await tester.scrollUntilVisible(
        find.text('儲存'),
        380,
        scrollable: find.byType(Scrollable).first,
      );
      await press(tester, '儲存');
      expect(client.writes.single['model'], 'saved-override');
      expect(client.writes.single.containsKey('apiKey'), false);
      final legacy = await _mount(tester, legacy: true);
      expect(find.text('服務來源'), findsNothing);
      await tester.enterText(field('API 位址'), 'https://legacy.example');
      await key(tester, 'API key', 'fake-legacy');
      await press(tester, '開始使用');
      expect(legacy.lookups, isEmpty);
      expect(legacy.writes.single.containsKey('provider'), false);
    },
  );
}
