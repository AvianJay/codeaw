import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:xml/xml_events.dart';

import 'file_kind.dart';
import 'table_preview.dart';
import 'text_preview.dart';

sealed class ArchivePreview {
  bool limited = false;
}

class ZipListing extends ArchivePreview {
  final entries = <({String name, int size})>[];
}

class OfficeText extends ArchivePreview {
  final blocks = <ReaderBlock>[];
}

class Workbook extends ArchivePreview {
  final sheets = <PreviewTable>[];
}

/// Runs in compute on native. Never extract paths to disk or follow links.
/// A ZIP listing reads just the central directory (not even symlink bodies).
ArchivePreview readArchivePreview(({Uint8List bytes, FileKind kind}) input) {
  final directory = ZipDirectory();
  final listing = ZipListing();
  final parts = _OfficeParts();
  final zip = input.kind == FileKind.zip;
  final headers = directory.headers(
    InputMemoryStream(input.bytes),
    files: !zip,
    verify: true,
  );
  var count = 0;
  for (final h in headers) {
    if (++count > 2000) {
      if (!zip) throw const FormatException();
      listing.limited = true;
      break;
    }
    if (h.filename.length > 1024 || h.uncompressedSize < 0) {
      throw const FormatException();
    }
    if (zip) {
      listing.entries.add((name: h.filename, size: h.uncompressedSize));
    } else if (h.filename.endsWith('.xml') || h.filename.endsWith('.rels')) {
      parts.entries[h.filename] = h;
    }
  }
  if (directory.filePosition < 0) throw const FormatException();
  return switch (input.kind) {
    FileKind.zip => listing,
    FileKind.docx => parts.document(slides: false),
    FileKind.pptx => parts.document(slides: true),
    FileKind.xlsx => parts.workbook(),
    _ => throw const FormatException(),
  };
}

extension on XmlStartElementEvent {
  String? attr(String key) {
    for (final a in attributes) {
      if (a.name == key) return a.value;
    }
    return null;
  }
}

/// Read only the text-bearing XML parts. No media, embedded objects, macros,
/// external relationships, or formula evaluation. Limit both individual
/// expanded parts and the total work across all slides/sheets.
class _OfficeParts {
  final entries = <String, ZipFileHeader>{};
  int _remaining = 8 * 1024 * 1024;

  Iterable<XmlEvent> _xml(String name) sync* {
    final header = entries[name];
    if (header == null ||
        header.uncompressedSize > 4 * 1024 * 1024 ||
        header.uncompressedSize > _remaining ||
        header.generalPurposeBitFlag.isOdd ||
        !const {0, 8}.contains(header.compressionMethod)) {
      throw const FormatException();
    }
    _remaining -= header.uncompressedSize;
    final file = header.file!;
    if (file.flags.isOdd ||
        !const {
          CompressionType.none,
          CompressionType.deflate,
        }.contains(file.compressionMethod)) {
      throw const FormatException();
    }
    final xml = utf8.decode(file.getStream().toUint8List());
    if (xml.contains('<!DOCTYPE')) throw const FormatException();
    var depth = 0;
    for (final event in parseEvents(
      xml,
      validateNesting: true,
      validateDocument: true,
    )) {
      if (event is XmlStartElementEvent &&
          !event.isSelfClosing &&
          ++depth > 80) {
        throw const FormatException();
      }
      if (event is XmlEndElementEvent) depth--;
      yield event;
      if (event is XmlStartElementEvent && event.isSelfClosing) {
        yield XmlEndElementEvent(event.name);
      }
    }
  }

  /// Use the workbook/presentation order, not lexicographic ZIP order. Only
  /// resolve exact internal worksheet/slide part names in this same archive.
  List<({String path, String title})> _orderedParts({required bool slides}) {
    final base = slides ? 'ppt' : 'xl';
    final index = slides ? 'presentation.xml' : 'workbook.xml';
    final folder = slides ? 'slides' : 'worksheets';
    final relationships = <String, String>{};
    for (final e in _xml(
      '$base/_rels/$index.rels',
    ).whereType<XmlStartElementEvent>()) {
      if (e.localName != 'Relationship' || e.attr('TargetMode') == 'External') {
        continue;
      }
      final target = e.attr('Target');
      final id = e.attr('Id');
      if (target == null || id == null) continue;
      final path = target.startsWith('/')
          ? target.substring(1)
          : '$base/$target';
      if (path.startsWith('$base/$folder/') && entries.containsKey(path)) {
        relationships[id] = path;
      }
    }
    final result = <({String path, String title})>[];
    for (final e in _xml('$base/$index').whereType<XmlStartElementEvent>()) {
      if (e.localName != (slides ? 'sldId' : 'sheet')) continue;
      if (!slides && const {'hidden', 'veryHidden'}.contains(e.attr('state'))) {
        continue;
      }
      final path = relationships[e.attr('r:id')];
      if (path != null) {
        result.add((
          path: path,
          title: e.attr('name') ?? '${result.length + 1}',
        ));
      }
    }
    if (result.isEmpty) throw const FormatException();
    return result;
  }

  OfficeText document({required bool slides}) {
    final output = OfficeText();
    final parts = slides
        ? _orderedParts(slides: true)
        : [(path: 'word/document.xml', title: '')];
    for (final part in parts.take(80)) {
      if (slides) output.blocks.add((text: '投影片 ${part.title}', heading: true));
      final paragraph = StringBuffer();
      var heading = false;
      var text = false;
      for (final event in _xml(part.path)) {
        if (event is XmlStartElementEvent) {
          switch (event.localName) {
            case 't':
              text = true;
            case 'br' || 'cr':
              paragraph.write('\n');
            case 'tab':
              paragraph.write('\t');
            case 'pStyle':
              final style = event.attr('w:val')?.toLowerCase() ?? '';
              heading = style.startsWith('heading') || style == 'title';
          }
        } else if (event is XmlTextEvent && text) {
          paragraph.write(event.value);
        } else if (event is XmlEndElementEvent) {
          if (event.localName == 't') text = false;
          if (event.localName == 'p') {
            final value = paragraph.toString().trim();
            if (value.isNotEmpty) {
              output.blocks.add((text: value, heading: heading));
            }
            if (output.blocks.length >= 3000) return output..limited = true;
            paragraph.clear();
            heading = false;
          }
        }
      }
    }
    output.limited = parts.length > 80;
    return output;
  }

  List<String> _strings(Workbook workbook) {
    const path = 'xl/sharedStrings.xml';
    final strings = <String>[];
    if (!entries.containsKey(path)) return strings;
    final value = StringBuffer();
    var text = false;
    for (final event in _xml(path)) {
      if (event is XmlStartElementEvent && event.localName == 't') text = true;
      if (event is XmlTextEvent && text) value.write(event.value);
      if (event is XmlEndElementEvent) {
        if (event.localName == 't') text = false;
        if (event.localName == 'si') {
          // Cap before reuse: thousands of cells can reference one string.
          if (value.length > PreviewTable.maxCellLength) {
            workbook.limited = true;
            strings.add(
              '${value.toString().substring(0, PreviewTable.maxCellLength - 1)}…',
            );
          } else {
            strings.add(value.toString());
          }
          value.clear();
        }
      }
    }
    return strings;
  }

  Workbook workbook() {
    final workbook = Workbook();
    final parts = _orderedParts(slides: false);
    final strings = _strings(workbook);
    for (final part in parts.take(12)) {
      final sheet = PreviewTable(sheetName: part.title);
      workbook.sheets.add(sheet);
      var row = <String>[];
      int number = 0, column = 0;
      String? type;
      var text = false;
      final cell = StringBuffer();
      events:
      for (final event in _xml(part.path)) {
        if (event is XmlStartElementEvent) {
          switch (event.localName) {
            case 'row':
              if (sheet.rows.length >= PreviewTable.maxRows) {
                sheet.limited = true;
                break events;
              }
              row = [];
              number = int.tryParse(event.attr('r') ?? '') ?? number + 1;
              column = 0;
            case 'c':
              cell.clear();
              type = event.attr('t');
              final ref = event.attr('r');
              if (ref != null) column = _columnIndex(ref);
            case 'v' || 't':
              text = true;
          }
        } else if (event is XmlTextEvent && text) {
          cell.write(event.value);
        } else if (event is XmlEndElementEvent) {
          switch (event.localName) {
            case 'v' || 't':
              text = false;
            case 'c':
              final value = cell.toString();
              final index = type == 's' ? int.tryParse(value) : null;
              sheet.setCell(row, column++, switch (type) {
                's' =>
                  index != null && index >= 0 && index < strings.length
                      ? strings[index]
                      : '',
                'b' => value == '1' ? 'TRUE' : 'FALSE',
                _ => value,
              });
            case 'row':
              sheet.addRow(number, row);
          }
        }
      }
    }
    if (parts.length > workbook.sheets.length) workbook.limited = true;
    return workbook;
  }
}

int _columnIndex(String reference) {
  var index = 0;
  for (final c in reference.codeUnits) {
    if (c < 65 || c > 90 || index > PreviewTable.maxColumns) break;
    index = index * 26 + c - 64;
  }
  return index - 1;
}
