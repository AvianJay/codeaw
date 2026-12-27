import 'dart:async';

import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/data_saver.dart';
import 'package:codeaw/data/file_download.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/table_preview.dart';
import 'package:codeaw/ui/common/code_view.dart';
import 'package:codeaw/ui/common/markdown.dart';
import 'package:codeaw/ui/files/file_view_page.dart';
import 'package:codeaw/ui/files/media_view.dart';
import 'package:codeaw/ui/files/table_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:video_player/video_player.dart';

class _Client extends BridgeClient {
  _Client(this.response)
    : super(
        HostConfig(
          name: 'Test',
          urls: ['wss://bridge.example/acp'],
          deviceId: 'test',
          deviceName: 'test',
          token: 'fixture',
        ),
      ) {
    status = ConnStatus.online;
  }

  Map<String, dynamic> response;
  final reads = <Map<String, dynamic>>[];
  final downloads = <String>[];
  final pending = Completer<DownloadedFile>();
  CancelToken? cancel;
  DownloadProgress? progress;

  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    expect(method, '_codeaw/fs/read');
    reads.add(params!);
    return response;
  }

  @override
  Future<DownloadedFile> downloadFile(
    String path, {
    required String name,
    DownloadProgress? onProgress,
    CancelToken? cancel,
  }) {
    downloads.add(path);
    progress = onProgress;
    this.cancel = cancel;
    return pending.future;
  }
}

Future<void> _open(
  WidgetTester tester,
  String path,
  _Client client, {
  int? line,
  bool saver = false,
  double scale = 1,
}) async {
  tester.view.physicalSize = const Size(320, 640);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final state = AppState(HostStore(), openSession: (_) {})
    ..client = client
    ..dataSaverMode = saver ? DataSaverMode.on : DataSaverMode.off;
  addTearDown(state.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        theme: ThemeData.dark(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(scale)),
          child: child!,
        ),
        home: FileViewPage(path: path, line: line),
      ),
    ),
  );
  await tester.pump();
}

class _Audio extends VideoPlayerController {
  _Audio() : super.asset('silent.wav') {
    value = const VideoPlayerValue(
      duration: Duration(minutes: 3),
      isInitialized: true,
    );
  }

  @override
  Future<void> play() async => value = value.copyWith(isPlaying: true);
  @override
  Future<void> pause() async => value = value.copyWith(isPlaying: false);
  @override
  Future<void> seekTo(Duration position) async =>
      value = value.copyWith(position: position);
}

void main() {
  testWidgets(
    'phone CSV: view a cell, switch to source, wrap, return to table',
    (tester) async {
      const csv = '書名,單價,庫存,備註\r\n"小鳥,圖鑑",240,25,"兩行\n說明"';
      final client = _Client({'text': csv});
      await _open(tester, '/report.CSV', client, scale: 1.4);
      await tester.pumpAndSettle();
      expect(find.text('2 列 · 4 欄'), findsOneWidget);
      expect(find.text('書名'), findsOneWidget);
      await tester.tap(find.text('小鳥,圖鑑'));
      await tester.pumpAndSettle();
      expect(find.text('A2'), findsOneWidget);
      expect(find.text('複製'), findsOneWidget);
      await tester.tap(find.text('關閉'));
      await tester.pumpAndSettle();
      await tester.drag(find.byType(FileTableView), const Offset(-400, 0));
      await tester.pumpAndSettle();
      await tester.tap(find.text('兩行\n說明'));
      await tester.pumpAndSettle();
      expect(find.text('D2'), findsOneWidget);
      await tester.tap(find.text('關閉'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('顯示原始碼'));
      await tester.pumpAndSettle();
      expect(tester.widget<CodeBlock>(find.byType(CodeBlock)).code, csv);
      await tester.tap(find.byTooltip('自動換行'));
      await tester.pumpAndSettle();
      expect(tester.widget<CodeBlock>(find.byType(CodeBlock)).wrap, isTrue);
      await tester.tap(find.byTooltip('顯示預覽'));
      await tester.pumpAndSettle();
      expect(find.byType(FileTableView), findsOneWidget);
      expect(client.reads, hasLength(1));
      expect(find.byTooltip('下載檔案'), findsOneWidget);
      expect(find.byTooltip('分享檔案'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'tall tables keep the first row visible without building all rows',
    (tester) async {
      final rows = List.generate(1100, (i) => 'item-$i\t$i');
      final client = _Client({'text': '項目\t數量\n${rows.join('\n')}'});
      await _open(tester, '/stock.tsv', client);
      await tester.pumpAndSettle();
      expect(find.text('僅顯示部分資料'), findsOneWidget);
      expect(find.text('item-0'), findsOneWidget);
      expect(find.text('item-998'), findsNothing);
      final header = tester.getTopLeft(find.text('項目'));
      await tester.drag(find.byType(ListView), const Offset(0, -920));
      await tester.pumpAndSettle();
      expect(find.text('item-0'), findsNothing);
      expect(tester.getTopLeft(find.text('項目')), header);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'Excel changes sheets and keeps sparse row and column coordinates',
    (tester) async {
      final summary = PreviewTable(sheetName: '摘要')..addRow(3, ['第一頁']);
      final more = PreviewTable(sheetName: '資料')..addRow(15, ['', '第二頁']);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(body: FileTableView(tables: [summary, more])),
        ),
      );
      await tester.tap(find.byType(DropdownButton<int>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('資料').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('第二頁'));
      await tester.pumpAndSettle();
      expect(find.text('B15'), findsOneWidget);
      expect(find.text('第一頁'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'JSON preview can show exact source, line links always start on the original',
    (tester) async {
      const original = '{"a":1,\n"b":2}';
      final client = _Client({'text': original});
      await _open(tester, '/data.json', client);
      String code() => tester.widget<CodeBlock>(find.byType(CodeBlock)).code;
      expect(code(), '{\n  "a": 1,\n  "b": 2\n}');
      await tester.tap(find.byTooltip('顯示原始碼'));
      await tester.pumpAndSettle();
      expect(code(), original);
      await _open(tester, '/data.json', _Client({'text': original}), line: 2);
      expect(code(), original);
    },
  );

  testWidgets(
    'truncated source loads more once, then reports the bridge limit',
    (tester) async {
      final client = _Client({'text': '{"a":1', 'truncated': true});
      await _open(tester, '/sample.json', client);
      expect(find.byType(CodeBlock), findsOneWidget);
      await tester.tap(find.text('載入更多'));
      await tester.pumpAndSettle();
      expect(client.reads.last['maxBytes'], 4 * 1024 * 1024);
      expect(find.text('載入更多'), findsNothing);
      expect(find.textContaining('4 MB'), findsOneWidget);
    },
  );

  testWidgets('SVG uses the text response, toggles source and resets zoom', (
    tester,
  ) async {
    const xml =
        '<svg viewBox="0 0 50 50"><circle cx="25" cy="25" r="20"/></svg>';
    final client = _Client({
      'text': xml,
      'mimeType': 'image/svg+xml',
      'binary': false,
    });
    await _open(tester, '/bird.svg', client);
    expect(find.byType(SvgPicture), findsOneWidget);
    final transform = tester
        .widget<InteractiveViewer>(find.byType(InteractiveViewer))
        .transformationController!;
    await tester.tap(find.byType(SvgPicture));
    await tester.pump(const Duration(milliseconds: 80));
    await tester.tap(find.byType(SvgPicture));
    await tester.pump();
    expect(transform.value.getMaxScaleOnAxis(), greaterThan(1));
    await tester.tap(find.byTooltip('重設縮放'));
    await tester.pump();
    expect(transform.value.getMaxScaleOnAxis(), 1);
    await tester.tap(find.byTooltip('顯示原始碼'));
    await tester.pumpAndSettle();
    expect(tester.widget<CodeBlock>(find.byType(CodeBlock)).code, xml);
    expect(client.downloads, isEmpty);
  });

  testWidgets(
    'bad SVG and JSON retain raw code, HTML uses passive reader mode',
    (tester) async {
      for (final path in ['/chart.svg', '/data.json']) {
        await _open(tester, path, _Client({'text': 'invalid input'}));
        expect(find.textContaining('已顯示原始碼'), findsOneWidget);
        expect(find.byType(CodeBlock), findsOneWidget);
        expect(find.byType(SvgPicture), findsNothing);
      }
      await _open(
        tester,
        '/index.htm',
        _Client({
          'text':
              '<html><h1>概覽</h1><script>script code</script><p>摘要</p></html>',
        }),
      );
      expect(find.text('概覽'), findsOneWidget);
      expect(find.text('摘要'), findsOneWidget);
      expect(find.textContaining('script code'), findsNothing);
      await _open(tester, '/readme.markdown', _Client({'text': '# Title'}));
      expect(find.byType(Markdown), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'binary gate skips unknown, empty, too-large and unsupported files',
    (tester) async {
      for (final path in [
        '/binary.xyz',
        '/empty.zip',
        '/large.pdf',
        '/large.docx',
      ]) {
        final client = _Client({
          'binary': true,
          'size': path == '/empty.zip' ? 0 : 64 * 1024 * 1024,
        });
        await _open(tester, path, client, scale: 1.5);
        expect(client.downloads, isEmpty);
        expect(find.text('載入預覽'), findsNothing);
        expect(find.text('下載檔案'), findsOneWidget);
        expect(find.text('分享檔案'), findsOneWidget);
        expect(tester.takeException(), isNull);
      }
    },
  );

  testWidgets(
    'a PDF with no NUL uses a real download; cancel cleans up a late result',
    (tester) async {
      final client = _Client({
        'text': '%PDF',
        'mimeType': 'application/pdf',
        'size': 100,
      });
      const path = r'D:\Test\100% #1 文件.pdf';
      await _open(tester, path, client);
      expect(client.downloads, [path]);
      expect(client.reads.single['maxBytes'], 8192);
      client.progress!(50, 100);
      await tester.pump();
      expect(find.textContaining('50%'), findsOneWidget);
      await tester.tap(find.text('取消載入'));
      await tester.pumpAndSettle();
      expect(client.cancel!.isCancelled, isTrue);
      var released = 0;
      client.pending.complete(
        DownloadedFile(
          path: 'unused',
          name: 'sample.pdf',
          size: 100,
          mimeType: 'application/pdf',
          dispose: () async {
            released++;
          },
        ),
      );
      await tester.pumpAndSettle();
      expect(released, 1);
      expect(find.text('載入預覽'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'data saver, big files and media transfer only on request; leaving cancels',
    (tester) async {
      for (final (path, button) in [
        ('file.pdf', '載入預覽'),
        ('file.docx', '載入預覽'),
        ('audio.wav', '載入音訊'),
        ('clip.mp4', '載入影片'),
      ]) {
        final client = _Client({
          'binary': true,
          'size': path.endsWith('pdf') ? 5 * 1024 * 1024 : 512,
        });
        await _open(tester, '/$path', client, saver: path.endsWith('docx'));
        expect(client.downloads, isEmpty);
        await tester.tap(find.text(button));
        await tester.pump();
        expect(client.downloads, ['/$path']);
        await tester.pumpWidget(const SizedBox.shrink());
        expect(client.cancel!.isCancelled, isTrue);
        client.pending.completeError(DownloadCancelled());
        await tester.pump();
        expect(tester.takeException(), isNull);
      }
    },
  );

  testWidgets('changed size and failed download offer a safe fallback', (
    tester,
  ) async {
    final client = _Client({'binary': true, 'size': 1024});
    await _open(tester, '/report.zip', client);
    client.progress!(0, 512 * 1024 * 1024);
    expect(client.cancel!.isCancelled, isTrue);
    client.pending.completeError(DownloadCancelled());
    await tester.pumpAndSettle();
    expect(find.textContaining('預覽上限'), findsOneWidget);
    final offline = _Client({'binary': true, 'size': 1024});
    await _open(tester, '/report.zip', offline);
    offline.pending.completeError(StateError('private error detail'));
    await tester.pumpAndSettle();
    expect(find.textContaining('private error detail'), findsNothing);
    expect(find.text('重試預覽'), findsOneWidget);
    expect(find.text('下載檔案'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'audio controls start paused, support seeking, and handle playback errors',
    (tester) async {
      final audio = _Audio();
      addTearDown(audio.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: MediaFileView(
              controller: audio,
              audio: true,
              name: '語音.wav',
              size: 200,
              failure: const Text('播放失敗'),
            ),
          ),
        ),
      );
      expect(audio.value.isPlaying, isFalse);
      await tester.tap(find.byTooltip('播放'));
      await tester.pumpAndSettle();
      expect(audio.value.isPlaying, isTrue);
      await tester.tap(find.byTooltip('暫停'));
      await tester.pumpAndSettle();
      expect(audio.value.isPlaying, isFalse);
      tester.widget<Slider>(find.byType(Slider)).onChangeEnd!(.5);
      await tester.pumpAndSettle();
      expect(find.text('01:30 / 03:00'), findsOneWidget);
      audio.value = const VideoPlayerValue.erroneous('codec');
      await tester.pumpAndSettle();
      expect(find.text('播放失敗'), findsOneWidget);
    },
  );
}
