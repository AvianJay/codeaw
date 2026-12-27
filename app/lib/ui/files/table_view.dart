import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../data/table_preview.dart';
import '../common/app_theme.dart';

/// Keep the header on screen, scroll all columns together and only build the
/// visible rows. A cell opens separately so long/multiline values stay usable
/// on a phone without making the entire table as wide as the longest string.
class FileTableView extends StatefulWidget {
  const FileTableView({super.key, required this.tables, this.limited = false});
  final List<PreviewTable> tables;
  final bool limited;

  @override
  State<FileTableView> createState() => _FileTableViewState();
}

class _FileTableViewState extends State<FileTableView> {
  int _index = 0;

  @override
  Widget build(BuildContext context) {
    final table = widget.tables[_index];
    final theme = Theme.of(context);
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          child: Row(
            children: [
              Icon(
                Icons.table_chart_outlined,
                size: 18,
                color: theme.colorScheme.primary,
              ),
              const SizedBox(width: 8),
              if (table.sheetName != null)
                Expanded(
                  child: DropdownButtonHideUnderline(
                    child: DropdownButton<int>(
                      value: _index,
                      isDense: true,
                      isExpanded: true,
                      items: [
                        for (final (i, sheet) in widget.tables.indexed)
                          DropdownMenuItem(
                            value: i,
                            child: Text(
                              sheet.sheetName!,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                      ],
                      onChanged: (value) {
                        if (value != null) setState(() => _index = value);
                      },
                    ),
                  ),
                )
              else
                Expanded(
                  child: Text('表格預覽', style: theme.textTheme.titleSmall),
                ),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  '${table.rows.length} 列 · ${table.columns} 欄',
                  textAlign: TextAlign.end,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
        ),
        if (widget.limited || table.limited)
          Text(
            '僅顯示部分資料',
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.warning,
            ),
          ),
        Expanded(
          child: table.columns == 0
              ? const Center(child: Text('沒有可顯示的資料'))
              : _Grid(key: ObjectKey(table), table: table),
        ),
      ],
    );
  }
}

class _Grid extends StatefulWidget {
  const _Grid({super.key, required this.table});
  final PreviewTable table;

  @override
  State<_Grid> createState() => _GridState();
}

class _GridState extends State<_Grid> {
  final _horizontal = ScrollController();
  final _vertical = ScrollController();

  @override
  void dispose() {
    _horizontal.dispose();
    _vertical.dispose();
    super.dispose();
  }

  static String _column(int index) =>
      (index >= 26 ? 'A' : '') + String.fromCharCode(65 + index % 26);

  Future<void> _showCell(String coordinate, String value) => showDialog<void>(
    context: context,
    builder: (context) => AlertDialog(
      title: Text(coordinate),
      content: SingleChildScrollView(child: SelectableText(value)),
      actions: [
        TextButton.icon(
          icon: const Icon(Icons.copy_rounded),
          label: const Text('複製'),
          onPressed: () {
            Clipboard.setData(ClipboardData(text: value));
            Navigator.pop(context);
          },
        ),
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('關閉'),
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) {
    final table = widget.table;
    final excel = table.sheetName != null;
    final scheme = Theme.of(context).colorScheme;
    final scale = MediaQuery.textScalerOf(context).scale(14) / 14;
    final rowHeight = 24 + 20 * scale;
    final gutter = 44 * scale;
    final numeric = List.filled(table.columns, true);
    final widths = List.generate(table.columns, (i) {
      var units = 7;
      for (final row in table.rows.take(40)) {
        if (i >= row.cells.length) continue;
        final value = row.cells[i];
        if (row.number != 1 &&
            value.isNotEmpty &&
            num.tryParse(value) == null) {
          numeric[i] = false;
        }
        var width = 0;
        for (final c in value.runes.take(25)) {
          width += c < 128 ? 1 : 2;
        }
        units = math.max(units, width);
      }
      return 24 + math.min(24, units) * 7.8 * scale;
    });
    return LayoutBuilder(
      builder: (context, box) {
        final width = widths.fold(gutter, (sum, w) => sum + w);
        final extra = math.max(0.0, box.maxWidth - width) / table.columns;
        Widget rowView(PreviewRow row, {bool header = false}) {
          final background = header
              ? scheme.secondaryContainer
              : row.number.isEven
              ? scheme.surfaceContainerLow
              : scheme.surface;
          final style = TextStyle(
            fontSize: 14,
            fontWeight: header ? FontWeight.w600 : FontWeight.normal,
            color: header ? scheme.onSecondaryContainer : scheme.onSurface,
          );
          Widget cell(int i) {
            final value = i < row.cells.length ? row.cells[i] : '';
            final coord = '${_column(i)}${row.number}';
            return InkWell(
              onTap: value.isEmpty || row.number == 0
                  ? null
                  : () => _showCell(coord, value),
              child: Container(
                alignment: row.number == 0
                    ? Alignment.center
                    : numeric[i]
                    ? Alignment.centerRight
                    : Alignment.centerLeft,
                width: widths[i] + extra,
                padding: const EdgeInsets.symmetric(horizontal: 12),
                decoration: BoxDecoration(
                  border: Border(
                    left: BorderSide(color: scheme.outlineVariant, width: .6),
                  ),
                ),
                child: Text(
                  value,
                  style: style,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            );
          }

          return Material(
            color: background,
            child: SizedBox(
              height: rowHeight,
              child: Row(
                children: [
                  SizedBox(
                    width: gutter,
                    child: Text(
                      row.number == 0 ? '#' : '${row.number}',
                      textAlign: TextAlign.center,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: style.copyWith(
                        fontSize: 12,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                  for (var i = 0; i < table.columns; i++) cell(i),
                ],
              ),
            ),
          );
        }

        return ScrollConfiguration(
          behavior: ScrollConfiguration.of(context).copyWith(scrollbars: false),
          child: Scrollbar(
            controller: _horizontal,
            thumbVisibility: true,
            child: SingleChildScrollView(
              controller: _horizontal,
              scrollDirection: Axis.horizontal,
              child: SizedBox(
                width: math.max(width, box.maxWidth),
                child: Column(
                  children: [
                    rowView(
                      excel
                          ? (
                              number: 0,
                              cells: List.generate(table.columns, _column),
                            )
                          : table.rows.first,
                      header: true,
                    ),
                    Expanded(
                      child: ListView.builder(
                        controller: _vertical,
                        padding: const EdgeInsets.only(bottom: 12),
                        itemExtent: rowHeight,
                        itemCount: table.rows.length - (excel ? 0 : 1),
                        itemBuilder: (_, i) =>
                            rowView(table.rows[i + (excel ? 0 : 1)]),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}
