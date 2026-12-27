import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:pdfrx/pdfrx.dart';

import '../../data/archive_preview.dart';
import '../../data/text_preview.dart';
import '../common/adaptive.dart';
import '../common/widgets.dart';

class DocumentTextView extends StatelessWidget {
  const DocumentTextView({
    super.key,
    required this.label,
    required this.blocks,
  });
  final String label;
  final List<ReaderBlock> blocks;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    if (blocks.isEmpty) return const Center(child: Text('沒有可預覽的文字'));
    return ContentScrollFrame(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
      builder: (_, padding) => SelectionArea(
        child: ListView.builder(
          padding: padding,
          itemCount: blocks.length + 1,
          itemBuilder: (_, i) {
            if (i == 0) {
              return Text(
                label,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              );
            }
            final block = blocks[i - 1];
            return Padding(
              padding: EdgeInsets.only(top: block.heading ? 24 : 12),
              child: Text(
                block.text,
                style: block.heading
                    ? theme.textTheme.titleLarge
                    : theme.textTheme.bodyLarge,
              ),
            );
          },
        ),
      ),
    );
  }
}

class ZipListView extends StatefulWidget {
  const ZipListView({super.key, required this.listing});
  final ZipListing listing;

  @override
  State<ZipListView> createState() => _ZipListViewState();
}

class _ZipListViewState extends State<ZipListView> {
  String _query = '';

  @override
  Widget build(BuildContext context) {
    final listing = widget.listing;
    final entries = _query.isEmpty
        ? listing.entries
        : listing.entries
              .where((e) => e.name.toLowerCase().contains(_query))
              .toList();
    final theme = Theme.of(context);
    return ContentFrame(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            child: TextField(
              decoration: InputDecoration(
                prefixIcon: const Icon(Icons.search_rounded),
                hintText: '搜尋壓縮檔內容',
                isDense: true,
                helperText:
                    '${entries.length} 個項目${listing.limited ? ' · 只列出前 ${listing.entries.length} 個項目' : ''}',
              ),
              onChanged: (value) =>
                  setState(() => _query = value.trim().toLowerCase()),
            ),
          ),
          Expanded(
            child: entries.isEmpty
                ? Center(child: Text(_query.isEmpty ? '空的壓縮檔' : '沒有符合的項目'))
                : ListView.builder(
                    key: ValueKey(_query),
                    itemCount: entries.length,
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    itemBuilder: (_, i) {
                      final entry = entries[i];
                      final folder = entry.name.endsWith('/');
                      return ListTile(
                        leading: Icon(
                          folder ? Icons.folder_rounded : fileIcon(entry.name),
                          color: folder
                              ? theme.colorScheme.primary
                              : theme.colorScheme.onSurfaceVariant,
                        ),
                        title: SelectableText(
                          entry.name,
                          style: theme.textTheme.bodyMedium,
                        ),
                        trailing: folder
                            ? null
                            : Text(
                                formatBytes(entry.size),
                                style: theme.textTheme.bodySmall,
                              ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}

class PdfFileView extends StatefulWidget {
  const PdfFileView({super.key, required this.bytes, required this.failure});
  final Uint8List bytes;
  final Widget failure;

  @override
  State<PdfFileView> createState() => _PdfFileViewState();
}

class _PdfFileViewState extends State<PdfFileView> {
  // No computer paths, bridge credentials, or cache collisions across hosts.
  static int _nextId = 0;
  final _source = 'preview-${_nextId++}';
  final _controller = PdfViewerController();
  int _page = 1, _pages = 0;

  void _setPage(int? page) {
    if (!mounted || !_controller.isReady || page == null) return;
    setState(() {
      _page = page;
      _pages = _controller.pageCount;
    });
  }

  @override
  Widget build(BuildContext context) => Column(
    children: [
      Expanded(
        child: PdfViewer.data(
          widget.bytes,
          sourceName: _source,
          controller: _controller,
          params: PdfViewerParams(
            backgroundColor: Theme.of(context).colorScheme.surfaceContainer,
            // Resize the page with the viewport instead of keeping the old
            // desktop scale after rotating a phone or narrowing a split view.
            sizeDelegateProvider: const PdfViewerSizeDelegateProviderSmart(
              smartMaxScale: 2.5,
            ),
            textSelectionParams: const PdfTextSelectionParams(),
            onViewerReady: (_, controller) =>
                _setPage(controller.pageNumber ?? 1),
            onPageChanged: _setPage,
            errorBannerBuilder: (_, _, _, _) => widget.failure,
          ),
        ),
      ),
      if (_pages > 0)
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            IconButton(
              tooltip: '上一頁',
              icon: const Icon(Icons.chevron_left_rounded),
              onPressed: _page <= 1
                  ? null
                  : () => _controller.goToPage(pageNumber: _page - 1),
            ),
            Flexible(
              child: Text(
                '$_page / $_pages',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            IconButton(
              tooltip: '下一頁',
              icon: const Icon(Icons.chevron_right_rounded),
              onPressed: _page >= _pages
                  ? null
                  : () => _controller.goToPage(pageNumber: _page + 1),
            ),
            IconButton(
              tooltip: '縮小',
              icon: const Icon(Icons.zoom_out_rounded),
              onPressed: _controller.zoomDown,
            ),
            IconButton(
              tooltip: '放大',
              icon: const Icon(Icons.zoom_in_rounded),
              onPressed: _controller.zoomUp,
            ),
            IconButton(
              tooltip: '符合頁寬',
              icon: const Icon(Icons.fit_screen_rounded),
              onPressed: () => _controller.goTo(
                _controller.calcMatrixFitWidthForPage(pageNumber: _page),
              ),
            ),
          ],
        ),
    ],
  );
}
