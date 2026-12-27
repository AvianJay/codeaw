import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:codeaw/data/archive_preview.dart';
import 'package:codeaw/data/file_kind.dart';
import 'package:codeaw/data/table_preview.dart';
import 'package:codeaw/data/text_preview.dart';
import 'package:flutter_test/flutter_test.dart';

Uint8List _zip(Map<String, String> files) {
  final archive = Archive();
  for (final file in files.entries) {
    archive.addFile(ArchiveFile.string(file.key, file.value));
  }
  return ZipEncoder().encodeBytes(archive);
}

ArchivePreview _read(FileKind kind, Map<String, String> files) =>
    readArchivePreview((bytes: _zip(files), kind: kind));

void main() {
  test(
    'recognizes text SVG and binary formats independently of the NUL heuristic',
    () {
      expect(
        FileKind.of('a', mimeType: 'image/svg+xml; charset=utf-8'),
        FileKind.svg,
      );
      expect(FileKind.of('a.SvG', binary: true), FileKind.binary);
      expect(FileKind.of(r'C:\a #1\demo.PDF'), FileKind.pdf);
      expect(FileKind.of('doc', mimeType: 'application/pdf'), FileKind.pdf);
      expect(FileKind.of('demo.MOV', binary: true), FileKind.video);
      expect(FileKind.of('demo.M4A'), FileKind.audio);
      expect(FileKind.of('doc', mimeType: 'image/png'), FileKind.image);
      expect(FileKind.of('data.TsV'), FileKind.tsv);
      expect(FileKind.of('data.csv', binary: true), FileKind.binary);
      expect(
        FileKind.of('report.XLSX', mimeType: 'application/zip'),
        FileKind.xlsx,
      );
      expect(FileKind.of('unknown', binary: true), FileKind.binary);
      expect(FileKind.of('a.DART'), FileKind.text);
      expect(FileKind.of('docs.markdown'), FileKind.markdown);
    },
  );

  test(
    'CSV and TSV preserve BOM-free headers, blank fields, quotes, CRLF and leading zeroes',
    () {
      final table = parseDelimited(
        '\uFEFF代號,名稱,備註,\r\n001,"甲,乙","引號""與\r\n換行",\r\n,,3\r\n',
      );
      expect(table.columns, 4);
      expect(table.rows, hasLength(3));
      expect(table.rows.first.cells, ['代號', '名稱', '備註', '']);
      expect(table.rows[1].cells, ['001', '甲,乙', '引號"與\r\n換行', '']);
      expect(table.rows[2].cells, ['', '', '3']);
      expect(parseDelimited('sep=;\r\nabc;1,2').rows.single.cells, [
        'abc',
        '1,2',
      ]);
      expect(parseDelimited('a;b\n1;2').rows.first.cells, ['a', 'b']);
      expect(parseDelimited('a\t"c\td"\t=1+1', tsv: true).rows.single.cells, [
        'a',
        'c\td',
        '=1+1',
      ]);
    },
  );

  test(
    'CSV bounds retained rows, columns, cell text, and hides a cut-off row',
    () {
      final table = parseDelimited(
        '${'x' * 4200}${',y' * 100}\n${'z\n' * 1300}',
      );
      expect(table.limited, isTrue);
      expect(table.columns, PreviewTable.maxColumns);
      expect(table.rows.length, PreviewTable.maxRows);
      expect(table.rows.first.cells.first, endsWith('…'));
      final partial = parseDelimited('a,b\n1,"incompl', truncated: true);
      expect(partial.rows, hasLength(1));
      expect(() => parseDelimited('a,b\n1,"incompl'), throwsFormatException);
      expect(
        prepareTextPreview((
          kind: FileKind.csv,
          text: '"broken',
          truncated: false,
        )).warning,
        isNotNull,
      );
    },
  );

  test('JSON changes whitespace only, even in a web build', () {
    const text =
        r'{"n":12345678901234567890,"n":1e+4,"s":"\"{,}: \\","a":[1,{},null]}';
    final result = prettyJson(text);
    expect(result, contains('\n  "n": 12345678901234567890,\n  "n": 1e+4,'));
    expect(result, contains(r'"s": "\"{,}: \\"'));
    expect(jsonDecode(result), jsonDecode(text));
    expect(
      prettyJson('\uFEFF{"a":1}\r\n \n[]', lines: true),
      '{\n  "a": 1\n}\n\n[]',
    );
    expect(
      prepareTextPreview((
        kind: FileKind.json,
        text: '[1,',
        truncated: false,
      )).warning,
      isNotNull,
    );
    expect(
      prepareTextPreview((
        kind: FileKind.json,
        text: '[]',
        truncated: true,
      )).pretty,
      isNull,
    );
  });

  test(
    'SVG preview accepts local definitions, rejects broken and external references',
    () {
      expect(
        canRenderSvg('<svg><defs><path id="a"/></defs><use href="#a"/></svg>'),
        isTrue,
      );
      for (final data in [
        '<svg><g></svg>',
        '<html/>',
        '<svg><script>test</script></svg>',
        '<svg><image href="https://example.com/a.png"/></svg>',
        '<!DOCTYPE svg><svg/>',
      ]) {
        expect(canRenderSvg(data), isFalse, reason: data);
      }
    },
  );

  test('HTML reader emits only inert text and document structure', () {
    final blocks = htmlReader('''
      <head><style>.x {color:red}</style></head>
      <body><h1>測試</h1><p>甲 &amp; <b>乙</b></p>
      <img src="https://example.com/test" alt="說明">
      <script>alert(1)</script><iframe>hidden</iframe>
      <div hidden>secret placeholder</div><li>一</li></body>
    ''');
    expect(blocks.first, (heading: true, text: '測試'));
    expect(blocks.map((b) => b.text), ['測試', '甲 & 乙', '說明', '• 一']);
  });

  test(
    'ZIP only lists names and sizes, including Unicode and directory paths',
    () {
      final result =
          _read(FileKind.zip, {'圖/小鳥.txt': 'test', 'dir/a.bin': 'abc'})
              as ZipListing;
      expect(result.entries, [
        (name: '圖/小鳥.txt', size: 4),
        (name: 'dir/a.bin', size: 3),
      ]);
      expect(
        () => readArchivePreview((bytes: Uint8List(8), kind: FileKind.zip)),
        throwsFormatException,
      );
    },
  );

  test(
    'DOCX shows text runs and headings without reading large unrelated entries',
    () {
      final doc =
          _read(FileKind.docx, {
                'word/document.xml': '''
        <w:document><w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
            <w:r><w:t>工作</w:t></w:r><w:r><w:t>計畫</w:t></w:r></w:p>
          <w:p><w:r><w:t>A &amp; B</w:t><w:br/><w:t>下一行</w:t></w:r></w:p>
        </w:body></w:document>''',
                'word/media/photo.jpg': 'x' * (4 * 1024 * 1024 + 1),
              })
              as OfficeText;
      expect(doc.blocks, [
        (text: '工作計畫', heading: true),
        (text: 'A & B\n下一行', heading: false),
      ]);
      expect(
        () => _read(FileKind.docx, {
          'word/document.xml': 'x' * (4 * 1024 * 1024 + 1),
        }),
        throwsFormatException,
      );
      expect(
        () =>
            _read(FileKind.docx, {'word/document.xml': '<!DOCTYPE doc><doc/>'}),
        throwsFormatException,
      );
    },
  );

  test(
    'PPTX uses presentation order and ignores external relationships and notes',
    () {
      final doc =
          _read(FileKind.pptx, {
                'ppt/slides/slide1.xml':
                    '<p:sld><a:p><a:t>結尾</a:t></a:p></p:sld>',
                'ppt/slides/slide10.xml':
                    '<p:sld><a:p><a:t>開場</a:t></a:p></p:sld>',
                'ppt/notesSlides/notesSlide1.xml': '<a:p><a:t>不顯示</a:t></a:p>',
                'ppt/_rels/presentation.xml.rels': '''
        <Relationships>
          <Relationship Target="slides/slide1.xml" Id="a"/>
          <Relationship Target="/ppt/slides/slide10.xml" Id="b"/>
          <Relationship TargetMode="External" Target="slides/slide1.xml" Id="c"/>
        </Relationships>''',
                'ppt/presentation.xml':
                    '<p:sldIdLst><p:sldId r:id="b"/><p:sldId r:id="c"/><p:sldId r:id="a"/></p:sldIdLst>',
              })
              as OfficeText;
      expect(doc.blocks.map((b) => b.text), ['投影片 1', '開場', '投影片 2', '結尾']);
    },
  );

  test(
    'Excel supports sheet order, shared strings, sparse cells and cached values only',
    () {
      final workbook =
          _read(FileKind.xlsx, {
                'xl/workbook.xml': '''
        <workbook><sheets>
          <sheet name="摘要" r:id="b"/>
          <sheet name="隱藏" state="hidden" r:id="x"/>
          <sheet name="明細" r:id="a"/>
        </sheets></workbook>''',
                'xl/_rels/workbook.xml.rels': '''
        <Relationships>
          <Relationship Target="worksheets/sheet1.xml" Id="a"/>
          <Relationship Target="/xl/worksheets/sheet2.xml" Id="b"/>
          <Relationship Target="worksheets/sheet1.xml" Id="x"/>
        </Relationships>''',
                'xl/sharedStrings.xml':
                    '<sst><si><r><t>合</t></r><r><t>計</t></r></si></sst>',
                'xl/worksheets/sheet2.xml': '''
        <worksheet><sheetData><row r="7">
          <c r="A7" t="s"><v>0</v></c><c r="C7"><f>1+1</f><v>2</v></c>
          <c r="D7" t="b"><v>1</v></c><c r="E7" t="inlineStr"><is><t>完工</t></is></c>
          <c r="XFD7"><v>1000</v></c>
        </row></sheetData></worksheet>''',
                'xl/worksheets/sheet1.xml':
                    '<worksheet><row r="8"><c r="AA8"><v>21</v></c></row></worksheet>',
              })
              as Workbook;
      expect(workbook.sheets.map((s) => s.sheetName), ['摘要', '明細']);
      final row = workbook.sheets.first.rows.single;
      expect(row.number, 7);
      expect(row.cells, ['合計', '', '2', 'TRUE', '完工']);
      expect(workbook.sheets.first.limited, isTrue);
      expect(workbook.sheets.last.columns, 27);
      expect(workbook.sheets.last.rows.single.cells.last, '21');
    },
  );
}
