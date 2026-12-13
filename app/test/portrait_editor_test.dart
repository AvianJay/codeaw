import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/companion.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/companion/companion_manage.dart';
import 'package:codeaw/ui/companion/portrait_editor.dart';
import 'package:codeaw/ui/companion/tool_catalog.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

// A 1x2 opaque red / translucent green PNG from the bridge portrait encoder.
const _image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAADklEQVR4XmP4z8AARg0AEngDfl/qAV8AAAAASUVORK5CYII=';

// Eight synthetic cells, no real pet artwork or provider calls.
const _grid =
    'iVBORw0KGgoAAAANSUhEUgAAAIAAAABACAYAAADS1n9/AAAAzUlEQVR42u3SMQ0AIADEwJfBhhOc4F8G4OJDckOr4JLkNJvlVrldLgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD8AWC8FZvlVrldDgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAvAFx2NDJKMhoWcgAAAABJRU5ErkJggg==';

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
      case '_codeaw/companion/tools/list':
        return {'tools': [], 'discovered': false};
      case '_codeaw/companion/animation/generate':
        generated = params;
        return wait?.future ?? {'image': _grid, 'action': params!['action'], 'columns': 4, 'rows': 2};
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
  expect(find.descendant(of: dialog, matching: find.textContaining('images.example.test')), findsOneWidget);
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

Future<void> _waitFor(WidgetTester tester, Finder finder) async {
  for (var i = 0; i < 300 && finder.evaluate().isEmpty; i++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump(const Duration(milliseconds: 16));
  }
  expect(finder, findsOneWidget);
}

void main() {
  testWidgets('chat-proposed animation is reviewed and generated once, previewed, then explicitly saved', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(375, 760));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final c = await _open(
      tester,
      overrides: {
        'supportsAnimations': true,
        'artDrafts': [
          {'id': 'tiny', 'kind': 'animation', 'action': 'custom', 'prompt': 'draft prompt'},
        ],
      },
    );
    await tester.ensureVisible(find.text('draft prompt'));
    await tester.tap(find.text('draft prompt'));
    await tester.pumpAndSettle();
    final dialog = find.byType(AlertDialog);
    final fields = find.descendant(of: dialog, matching: find.byType(TextField));
    expect(find.descendant(of: dialog, matching: find.textContaining('images.example.test')), findsOneWidget);
    expect(find.descendant(of: dialog, matching: find.text('draft prompt')), findsOneWidget);
    await tester.enterText(fields.at(0), 'grid-model');
    await tester.enterText(fields.at(1), 'eight frames');
    expect(c.generated, isNull);
    expect(c.saved, isNull);
    await tester.tap(find.text('產生 8 格'));
    await tester.pump();
    expect(c.generated, {
      'id': c.generated!['id'],
      'prompt': 'eight frames',
      'model': 'grid-model',
      'approved': true,
      'expectedProvider': 'custom',
      'expectedBaseUrl': c.info['baseUrl'],
      'action': 'custom',
    });
    await _waitFor(tester, find.byTooltip('下一格'));
    await tester.ensureVisible(find.byTooltip('下一格'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('下一格'));
    await tester.pump();
    expect(find.byTooltip('播放'), findsOneWidget);
    await tester.ensureVisible(find.text('待機時也播放這組工作動作'));
    await tester.tap(find.text('待機時也播放這組工作動作'));
    await tester.pumpAndSettle();
    expect(c.saved, isNull);
    await tester.tap(find.text('使用動畫'));
    await tester.pumpAndSettle();
    expect(find.text('新動畫（待儲存）'), findsOneWidget);
    expect(c.saved, isNull);
    await _save(tester);
    final settings = c.saved!;
    expect(settings['animation']['version'], 3);
    expect(settings['animation']['frameMs'], 125);
    expect(settings['animation']['approved'], isTrue);
    expect(settings['animation']['playOnIdle'], isTrue);
    expect(settings['animation']['rgba'].length, 1536 * 2496 * 4 ~/ 3 * 4);
    expect(settings.keys, isNot(contains('portrait')));
    expect(settings.keys, isNot(contains('prompt')));
    expect(settings.keys, isNot(contains('replaceAnimationId')));
    expect(c.cancelled, isNull);
  });

  testWidgets('CPA failures describe the stage without showing the upstream body', (tester) async {
    final c = await _open(tester, overrides: {'supportsAnimations': true, 'provider': 'cpa'});
    c.wait = Completer();
    await tester.tap(find.text('AI 逐格動畫'));
    await tester.pumpAndSettle();
    final fields = find.descendant(of: find.byType(AlertDialog), matching: find.byType(TextField));
    await tester.enterText(fields.at(0), 'gpt-image-2.6');
    await tester.enterText(fields.at(1), '貓咪轉圈');
    await tester.tap(find.text('產生 8 格'));
    await tester.pump();
    c.wait!.completeError(RpcError(-32602, 'Image generation failed [IMAGE_HTTP_429] NEVER_SHOW_THIS'));
    await tester.pumpAndSettle();
    expect(find.textContaining('HTTP 429'), findsOneWidget);
    expect(find.textContaining('NEVER_SHOW_THIS'), findsNothing);
    expect(c.saved, isNull);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
  });

  testWidgets('a missing original atlas can reuse one paid grid for a local preview', (tester) async {
    // The test HTTP client intentionally fails the original pet's sprite load.
    final c = await _open(
      tester,
      overrides: {
        'supportsAnimations': true,
        'persona': {'name': 'cat', 'petId': 'miu-meo'},
      },
    );
    await tester.tap(find.text('AI 逐格動畫'));
    await tester.pumpAndSettle();
    final dialog = find.byType(AlertDialog);
    final fields = find.descendant(of: dialog, matching: find.byType(TextField));
    await tester.enterText(fields.at(0), 'gpt-image-2.6');
    await tester.enterText(fields.at(1), '貓咪轉圈');
    await tester.tap(find.text('產生 8 格'));
    await tester.pump();
    expect(c.generated, isNotNull);
    final retry = find.textContaining('沿用剛才的圖片重做預覽（不再生圖）');
    await _waitFor(tester, retry);
    expect(find.textContaining('已收到新圖'), findsOneWidget);
    c.generated = null;
    final checkbox = find.descendant(of: dialog, matching: find.byType(CheckboxListTile)).first;
    await tester.ensureVisible(checkbox);
    await tester.pumpAndSettle();
    await tester.tap(checkbox);
    await tester.pumpAndSettle();
    await tester.ensureVisible(retry);
    await tester.pumpAndSettle();
    await tester.tap(retry);
    await tester.pump();
    await _waitFor(tester, find.byTooltip('下一格'));
    expect(c.generated, isNull);
    expect(c.saved, isNull);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
  });

  testWidgets('animation cancel aborts the same job and ignores a late paid response', (tester) async {
    final c = await _open(tester, overrides: {'supportsAnimations': true});
    c.wait = Completer();
    await tester.tap(find.text('AI 逐格動畫'));
    await tester.pumpAndSettle();
    final fields = find.descendant(of: find.byType(AlertDialog), matching: find.byType(TextField));
    await tester.enterText(fields.at(0), 'model');
    await tester.enterText(fields.at(1), 'a cat');
    await tester.tap(find.text('產生 8 格'));
    await tester.pump();
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(c.cancelled, c.generated!['id']);
    c.wait!.complete({'image': _grid, 'action': 'working', 'columns': 4, 'rows': 2});
    await tester.pumpAndSettle();
    expect(find.text('新動畫（待儲存）'), findsNothing);
    expect(c.saved, isNull);
  });

  testWidgets('file import works offline without AI and cancellation keeps the prior pet', (tester) async {
    final c = await _open(tester, overrides: {'supportsAnimations': true, 'provider': 'den'});
    final dir = Directory.systemTemp.createTempSync('codeaw-animation-');
    final file = File('${dir.path}/frames.png')..writeAsBytesSync(base64Decode(_grid));
    addTearDown(() => dir.deleteSync(recursive: true));
    const channel = MethodChannel('plugins.flutter.io/file_selector');
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (call) async {
      expect(call.method, 'openFile');
      return [file.path];
    });
    await tester.tap(find.text('匯入動畫'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('用 8 格動作建立新頭像'));
    await tester.pump();
    await _waitFor(tester, find.byTooltip('下一格'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(find.text('新動畫（待儲存）'), findsNothing);
    expect(c.generated, isNull);
    expect(c.saved, isNull);
  });

  testWidgets('replacing a saved animation requires confirmation tied to its exact ID', (tester) async {
    final id = 'codeaw-animation-${'a' * 64}';
    final c = await _open(
      tester,
      overrides: {
        'supportsAnimations': true,
        'persona': {'name': 'cat', 'petId': id},
      },
    );
    expect(find.text('匯出原動畫'), findsOneWidget);
    await tester.tap(find.text('已儲存的動態頭像'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('預設貓咪').last);
    await tester.pumpAndSettle();
    await _save(tester);
    expect(find.text('先匯出'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(c.saved, isNull);
    await tester.tap(find.text('儲存'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('取代並儲存'));
    await tester.pumpAndSettle();
    expect(c.saved!['replaceAnimationId'], id);
    expect(c.saved!['persona']['petId'], isNull);
  });

  testWidgets('skill titles and IDs are visible and searchable in the tools tab', (tester) async {
    final client = _Client()
      ..info['skills'] = [
        {'id': 'frames', 'title': '逐格分鏡', 'description': '生成分鏡草稿'},
      ];
    final api = CompanionApi(client)..info = CompanionInfo(client.info);
    addTearDown(api.dispose);
    addTearDown(client.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: ToolCatalog(api: api)),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('逐格分鏡'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'not a match');
    await tester.pumpAndSettle();
    expect(find.text('逐格分鏡'), findsNothing);
    await tester.enterText(find.byType(TextField), 'frames');
    await tester.pumpAndSettle();
    expect(find.text('逐格分鏡'), findsOneWidget);
  });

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

  testWidgets('new bridge preselects its first ranked suggestion without spending', (tester) async {
    final c = await _open(tester, overrides: {'supportsImageTool': true});
    await tester.tap(find.text('AI 生圖'));
    await tester.pumpAndSettle();
    final fields = find.descendant(of: find.byType(AlertDialog), matching: find.byType(TextField));
    expect(tester.widget<TextField>(fields.first).controller!.text, 'test-image-id');
    expect(c.generated, isNull);
  });

  testWidgets('stored image override wins over discovery without changing the chat model', (tester) async {
    final c = await _open(tester, overrides: {'supportsImageTool': true, 'imageModel': 'custom/studio'});
    await tester.tap(find.text('AI 生圖'));
    await tester.pumpAndSettle();
    final fields = find.descendant(of: find.byType(AlertDialog), matching: find.byType(TextField));
    expect(tester.widget<TextField>(fields.first).controller!.text, 'custom/studio');
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    await _save(tester);
    expect(c.saved!['imageModel'], 'custom/studio');
    expect(c.saved!['model'], 'chat-test');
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
    expect(find.text('AI 逐格動畫'), findsNothing);
    expect(find.text('匯入動畫'), findsNothing);
  });

  test('invalid files do not become portrait drafts', () async {
    await expectLater(PortraitDraft.decode(base64Decode('')), throwsFormatException);
  });
}
