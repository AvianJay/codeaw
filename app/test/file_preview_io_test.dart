@TestOn('vm')
library;

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/file_download.dart';
import 'package:codeaw/data/file_kind.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/ui/files/binary_preview.dart';
import 'package:codeaw/ui/files/document_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pdfrx/pdfrx.dart';

class _Download extends BridgeClient {
  _Download(this.file)
    : super(
        HostConfig(
          name: 'test',
          urls: ['wss://bridge.example/acp'],
          deviceId: 'test',
          deviceName: 'test',
          token: 'fixture',
        ),
      );
  final File file;
  bool released = false;

  @override
  Future<DownloadedFile> downloadFile(
    String path, {
    required String name,
    DownloadProgress? onProgress,
    CancelToken? cancel,
  }) async {
    return DownloadedFile(
      path: file.path,
      name: name,
      size: file.lengthSync(),
      mimeType: 'application/octet-stream',
      dispose: () async {
        file.deleteSync();
        released = true;
      },
    );
  }
}

// Two small, blank pages. Build an actual cross-reference table so PDFium
// doesn't have to repair a broken fixture before testing navigation.
Uint8List _pdf() {
  final objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    for (var i = 0; i < 2; i++)
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 210 297] /Resources <<>> >>',
  ];
  final pdf = StringBuffer('%PDF-1.4\n');
  final offsets = <int>[];
  for (final (i, body) in objects.indexed) {
    offsets.add(pdf.length);
    pdf.writeln('${i + 1} 0 obj\n$body\nendobj');
  }
  final xref = pdf.length;
  pdf.writeln('xref\n0 5\n0000000000 65535 f ');
  for (final offset in offsets) {
    pdf.writeln('${offset.toString().padLeft(10, '0')} 00000 n ');
  }
  pdf.writeln('trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n$xref\n%%EOF');
  return ascii.encode(pdf.toString());
}

Future<void> _pumpUntil(WidgetTester tester, Finder target) async {
  for (var i = 0; i < 250 && target.evaluate().isEmpty; i++) {
    // Release the real file I/O and decoder isolate between fake frames.
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 20)),
    );
    await tester.pump(const Duration(milliseconds: 50));
  }
  expect(target, findsOneWidget);
}

Future<_Download> _show(
  WidgetTester tester,
  FileKind kind,
  Uint8List data,
) async {
  final dir = Directory.systemTemp.createTempSync('codeaw-preview-test-');
  addTearDown(() => dir.deleteSync(recursive: true));
  final client = _Download(
    File('${dir.path}/preview.${kind.name}')..writeAsBytesSync(data),
  );
  addTearDown(client.dispose);
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = const Size(340, 560);
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: BinaryPreview(
          client: client,
          kind: kind,
          path: '/folder/preview.${kind.name}',
          size: data.length,
          dataSaver: false,
        ),
      ),
    ),
  );
  return client;
}

void main() {
  testWidgets(
    'local PDF opens with page controls and releases its temporary file',
    (tester) async {
      await tester.runAsync(() => pdfrxInitialize());
      final client = await _show(tester, FileKind.pdf, _pdf());
      await _pumpUntil(tester, find.byType(PdfFileView));
      await _pumpUntil(tester, find.text('1 / 2'));
      expect(client.released, isTrue);
      await tester.tap(find.byTooltip('下一頁'));
      await tester.pump();
      await _pumpUntil(tester, find.text('2 / 2'));
      await tester.tap(find.byTooltip('上一頁'));
      await tester.pump();
      await _pumpUntil(tester, find.text('1 / 2'));
      await tester.pump(const Duration(milliseconds: 300));
      final controller = tester
          .widget<PdfViewer>(find.byType(PdfViewer))
          .controller!;
      final page = controller.layout.pageLayouts.first;
      tester.view.physicalSize = const Size(720, 340);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      tester.view.physicalSize = const Size(320, 660);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(page.width * controller.currentZoom, lessThanOrEqualTo(320));
      await tester.tap(find.byTooltip('放大'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(page.width * controller.currentZoom, greaterThan(320));
      await tester.tap(find.byTooltip('符合頁寬'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(page.width * controller.currentZoom, lessThanOrEqualTo(320));
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(seconds: 2));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('ZIP search filters entries without extracting files', (
    tester,
  ) async {
    final archive = Archive()
      ..addFile(ArchiveFile.string('資料/報表.csv', 'item,count'))
      ..addFile(ArchiveFile.string('README.md', '# Title'));
    final client = await _show(
      tester,
      FileKind.zip,
      ZipEncoder().encodeBytes(archive),
    );
    await _pumpUntil(tester, find.byType(ZipListView));
    expect(client.released, isTrue);
    expect(client.file.parent.listSync(), isEmpty);
    expect(find.text('資料/報表.csv'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'read');
    await tester.pump();
    expect(find.text('資料/報表.csv'), findsNothing);
    expect(find.text('README.md'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'corrupt Office input releases the temporary file and allows export',
    (tester) async {
      final client = await _show(tester, FileKind.docx, Uint8List(10));
      await _pumpUntil(tester, find.text('重試預覽'));
      expect(client.released, isTrue);
      expect(find.text('下載檔案'), findsOneWidget);
      expect(find.text('分享檔案'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
