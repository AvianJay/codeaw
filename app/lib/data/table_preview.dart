/// Shared by delimited text and Excel. Values are always text: never evaluate
/// formulas, normalize numbers, or lose leading zeroes in identifiers.
typedef PreviewRow = ({int number, List<String> cells});

class PreviewTable {
  PreviewTable({this.sheetName});

  static const maxRows = 1000;
  static const maxColumns = 40;
  static const maxCellLength = 4096;

  final String? sheetName;
  final rows = <PreviewRow>[];
  int columns = 0;
  bool limited = false;

  void setCell(List<String> row, int column, String value) {
    if (column < 0 || column >= maxColumns) {
      limited = true;
      return;
    }
    while (row.length <= column) {
      row.add('');
    }
    if (value.length > maxCellLength) {
      value = '${value.substring(0, maxCellLength)}…';
      limited = true;
    }
    row[column] = value;
  }

  void addRow(int number, List<String> cells) {
    if (rows.length >= maxRows) {
      limited = true;
      return;
    }
    if (columns < cells.length) columns = cells.length;
    rows.add((number: number, cells: cells));
  }
}

/// CSV/TSV with quoted separators, embedded line breaks and doubled quotes.
/// Only retain a bounded rectangle, even if a row has millions of separators.
PreviewTable parseDelimited(
  String text, {
  bool tsv = false,
  bool truncated = false,
}) {
  final table = PreviewTable();
  var i = text.startsWith('\uFEFF') ? 1 : 0;
  var separator = tsv ? 9 : 44;
  if (!tsv) {
    // Excel also exports CSV with a semicolon in some locales.
    final end = text.indexOf(RegExp(r'[\r\n]'), i);
    final first = text.substring(i, end < 0 ? text.length : end);
    if (first.length == 5 &&
        const {'sep=;', 'sep=,'}.contains(first.toLowerCase())) {
      separator = first.codeUnitAt(4);
      i += first.length;
      if (text.startsWith('\r', i)) i++;
      if (text.startsWith('\n', i)) i++;
    } else if (!first.contains(',') && first.contains(';')) {
      separator = 59;
    }
  }
  while (i < text.length) {
    if (table.rows.length >= PreviewTable.maxRows) {
      table.limited = true;
      break;
    }
    final row = <String>[];
    while (true) {
      final quoted = text.startsWith('"', i);
      if (quoted) i++;
      final start = i;
      while (i < text.length) {
        final c = text.codeUnitAt(i);
        if (!quoted && (c == separator || c == 10 || c == 13)) break;
        if (quoted && c == 34) {
          if (!text.startsWith('"', i + 1)) break;
          i++;
        }
        i++;
      }
      if (i == text.length && truncated) return table;
      final cell = text.substring(start, i);
      if (quoted) {
        if (i == text.length) throw const FormatException('未結束的引號');
        i++;
        while (text.startsWith(' ', i)) {
          i++;
        }
        if (i == text.length && truncated) return table;
      }
      table.setCell(
        row,
        row.length,
        quoted ? cell.replaceAll('""', '"') : cell,
      );
      if (i == text.length) break;
      final next = text.codeUnitAt(i++);
      if (next == separator) continue;
      if (next == 13 && text.startsWith('\n', i)) i++;
      if (next != 13 && next != 10) throw const FormatException('欄位分隔錯誤');
      break;
    }
    table.addRow(table.rows.length + 1, row);
  }
  return table;
}
