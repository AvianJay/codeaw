import 'dart:async';
import 'dart:convert';

import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/companion/companion_manage.dart';
import 'package:codeaw/ui/companion/portrait_editor.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

// A 1x2 opaque red / translucent green PNG from the bridge portrait encoder.
const _image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAADklEQVR4XmP4z8AARg0AEngDfl/qAV8AAAAASUVORK5CYII=';

class _Client extends BridgeClient {
  _Client()
    : super(HostConfig(name: 'PC', urls: ['ws://localhost/acp'], token: 't', deviceId: 'phone', deviceName: 'phone'));

  final info = <String, dynamic>{
    'enabled': true,
    'configured': true,
    'supportsPortraits': true,
    'provider': 'custom',
    'baseUrl': 'https://images.example.test/v1',
    'model': 'chat-test',
    'protocol': 'chat',
    'persona': <String, dynamic>{'name': '喵喵', 'personality': '原本的個性', 'language': '繁體中文'},
    'pets': [
      <String, dynamic>{'id': 'miu-meo', 'displayName': 'Miu Meo'},
    ],
  };
  Map<String, dynamic>? saved;
  Map<String, dynamic>? generated;
  String? cancelled;
  Completer<Map<String, dynamic>>? wait;

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    switch (method) {
      case '_codeaw/companion/get':
        return info;
      case '_codeaw/companion/models':
        return {
          'models': ['chat-test'],
          'imageModels': ['test-image-id'],
        };
      case '_codeaw/companion/portrait/generate':
        generated = params;
        return wait?.future ?? {'image': _image};
      case '_codeaw/companion/portrait/cancel':
        cancelled = params!['id'] as String;
        return {};
      case '_codeaw/companion/configure':
        saved = params!['settings'] as Map<String, dynamic>;
        return {...info, 'persona': saved!['persona']};
    }
    return <String, dynamic>{};
  }
}

Future<_Client> _open(WidgetTester tester, {Map<String, dynamic> overrides = const {}}) async {
  final client = _Client()..info.addAll(overrides);
  final state = AppState(HostStore(), openSession: (_) {})..companion = CompanionApi(client);
  addTearDown(() {
    state.dispose();
    client.dispose();
  });
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        home: Scaffold(body: CompanionSettingsForm(api: state.companion!)),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return client;
}

Future<void> _dialog(WidgetTester tester) async {
  await tester.tap(find.text('AI 生圖'));
  await tester.pumpAndSettle();
  final dialog = find.byType(AlertDialog);
  expect(
    find.descendant(of: dialog, matching: find.textContaining('images.example.test')),
    findsOneWidget,
  );
  final fields = find.descendant(of: dialog, matching: find.byType(TextField));
  await tester.enterText(fields.at(0), 'portrait-1');
  await tester.enterText(fields.at(1), 'mint scarf');
  await tester.pumpAndSettle();
}

Future<void> _save(WidgetTester tester) async {
  await tester.scrollUntilVisible(find.text('儲存'), 400, scrollable: find.byType(Scrollable).first);
  await tester.pumpAndSettle();
  await tester.tap(find.text('儲存'));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('templates update the editable persona, can be undone and leave Codex pets available', (tester) async {
    final c = await _open(tester);
    await tester.tap(find.text('程式搭檔'));
    await tester.pumpAndSettle();
    expect(find.text('阿碼'), findsOneWidget);
    await tester.tap(find.widgetWithText(ActionChip, '復原'));
    await tester.pumpAndSettle();
    expect(find.text('喵喵'), findsOneWidget);
    await tester.tap(find.text('預設貓咪'));
    await tester.pumpAndSettle();
    expect(find.text('Miu Meo').hitTestable(), findsOneWidget);
    await tester.tap(find.text('預設貓咪').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('程式搭檔'));
    await tester.pumpAndSettle();
    expect(c.saved, isNull);
    await _save(tester);
    expect(c.saved!['persona']['name'], '阿碼');
    expect(c.saved!['persona']['personality'], contains('實測和推測'));
    expect(c.saved!['persona']['language'], '繁體中文');
    expect(c.saved!.containsKey('portrait'), isFalse);
    expect(c.generated, isNull);
  });

  testWidgets('discovered image model IDs are editable suggestions, never auto-submitted', (tester) async {
    final c = await _open(tester);
    await tester.tap(find.text('AI 生圖'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('選擇生圖模型'));
    await tester.pumpAndSettle();
    expect(find.text('chat-test').hitTestable(), findsNothing);
    await tester.tap(find.text('test-image-id'));
    await tester.pumpAndSettle();
    expect(find.text('test-image-id'), findsOneWidget);
    expect(c.generated, isNull);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(c.saved, isNull);
  });

  testWidgets('cancel aborts the matching generation and never applies its late result', (tester) async {
    final c = await _open(tester);
    c.wait = Completer();
    await _dialog(tester);
    expect(c.generated, isNull);
    await tester.tap(find.text('產生一張'));
    await tester.pump();
    final id = c.generated!['id'];
    expect(c.generated, {
      'id': id,
      'model': 'portrait-1',
      'prompt': 'mint scarf',
      'expectedBaseUrl': c.info['baseUrl'],
    });
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    c.wait!.complete({'image': _image});
    await tester.pumpAndSettle();
    expect(c.cancelled, id);
    expect(find.text('新頭像（待儲存）'), findsNothing);
    expect(c.saved, isNull);
  });

  testWidgets('a generated image is only sent as normalized pixels on explicit use and save', (tester) async {
    final c = await _open(tester);
    await _dialog(tester);
    await tester.tap(find.text('產生一張'));
    await tester.pump();
    // Allow the native image codec to finish in real time.
    for (var i = 0; i < 50 && find.text('使用這張').evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.pump();
    }
    expect(find.text('使用這張'), findsOneWidget);
    expect(c.saved, isNull);
    await tester.tap(find.text('使用這張'));
    await tester.pumpAndSettle();
    expect(find.text('新頭像（待儲存）'), findsOneWidget);
    expect(c.saved, isNull);
    await _save(tester);
    expect(c.saved!['portrait'], {'width': 1, 'height': 2, 'rgba': '/wAA/wD/AIA='});
    expect(c.saved!.containsKey('prompt'), isFalse);
    expect(c.cancelled, isNull);
  });

  testWidgets('Den permits local selection but not generation', (tester) async {
    final c = await _open(tester, overrides: {'provider': 'den'});
    expect(find.text('選擇圖片'), findsOneWidget);
    expect(find.textContaining('Den 不支援生圖'), findsOneWidget);
    await tester.tap(find.text('AI 生圖'));
    await tester.pumpAndSettle();
    expect(find.byType(AlertDialog), findsNothing);
    expect(c.generated, isNull);
  });

  testWidgets('older bridges keep persona editing without unsupported actions', (tester) async {
    await _open(tester, overrides: {'supportsPortraits': false});
    expect(find.text('程式搭檔'), findsOneWidget);
    expect(find.text('選擇圖片'), findsNothing);
    expect(find.text('AI 生圖'), findsNothing);
  });

  test('invalid files do not become portrait drafts', () async {
    await expectLater(PortraitDraft.decode(base64Decode('')), throwsFormatException);
  });
}
