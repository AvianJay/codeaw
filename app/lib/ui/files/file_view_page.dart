import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:path/path.dart' as p;

import '../../acp/jsonrpc.dart';
import '../../app_state.dart';
import '../../data/bridge_client.dart';
import '../../data/bridge_image.dart';
import '../../data/file_kind.dart';
import '../../data/models.dart';
import '../../data/text_preview.dart';
import '../common/adaptive.dart';
import '../common/code_view.dart';
import '../common/image_preview.dart';
import '../common/markdown.dart';
import 'binary_preview.dart';
import 'document_view.dart';
import 'file_export.dart';
import 'table_view.dart';

class FileViewPage extends StatelessWidget {
  const FileViewPage({
    super.key,
    required this.path,
    this.line,
    this.embedded = false,
  });
  final String path;
  final int? line;
  final bool embedded;

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final client = state.client;
    if (client == null) {
      return Scaffold(
        appBar: AppBar(),
        body: const Center(child: Text('請先連上電腦')),
      );
    }
    // A host/path change must release the old transfer, decoder and scroll state.
    return _FileViewer(
      key: ValueKey((client, path, line)),
      client: client,
      path: normalizeBridgePath(path),
      line: line,
      embedded: embedded,
      dataSaver: state.dataSaver,
    );
  }
}

class _FileViewer extends StatefulWidget {
  const _FileViewer({
    super.key,
    required this.client,
    required this.path,
    required this.line,
    required this.embedded,
    required this.dataSaver,
  });
  final BridgeClient client;
  final String path;
  final int? line;
  final bool embedded;
  final bool dataSaver;

  @override
  State<_FileViewer> createState() => _FileViewerState();
}

class _FileViewerState extends State<_FileViewer> {
  static const _maxRead = 4 * 1024 * 1024;
  final _scroll = ScrollController();
  final _transform = TransformationController();
  FileKind? _kind;
  TextPreview _preview = const TextPreview();
  String? _error;
  int _size = 0;
  String _text = '';
  bool _truncated = false;
  bool _atLimit = false;
  bool _loading = false;
  bool _wrap = false;
  bool _rendered = true;
  bool get _canRender =>
      _kind?.hasSource == true &&
      _kind != FileKind.text &&
      _preview.warning == null;
  bool get _showPreview => _canRender && _rendered;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _scroll.dispose();
    _transform.dispose();
    super.dispose();
  }

  Future<void> _load({bool more = false}) async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final byName = FileKind.of(widget.path);
      final file =
          await widget.client.request('_codeaw/fs/read', {
                'path': widget.path,
                if (more)
                  'maxBytes': _maxRead
                else if (byName.useDownload || byName == FileKind.image)
                  'maxBytes': 8192,
              })
              as Map<String, dynamic>;
      if (!mounted) return;
      final kind = FileKind.of(
        widget.path,
        mimeType: file['mimeType'] as String?,
        binary: file['binary'] == true,
      );
      final text = kind.hasSource ? file['text'] as String? ?? '' : '';
      final truncated = kind.hasSource && file['truncated'] == true;
      var preview = const TextPreview();
      if (kind.hasSource &&
          kind != FileKind.text &&
          kind != FileKind.markdown) {
        final input = (kind: kind, text: text, truncated: truncated);
        preview = text.length < 64 * 1024
            ? prepareTextPreview(input)
            : await compute(prepareTextPreview, input);
      }
      if (!mounted) return;
      setState(() {
        _kind = kind;
        _size = (file['size'] as num?)?.toInt() ?? 0;
        _text = text;
        _preview = preview;
        _truncated = truncated;
        _atLimit = more;
        // Keep Markdown's existing reader mode. Links to lines in a table
        // or reformatted JSON, in contrast, must open the original source.
        if (!more) {
          _rendered =
              (widget.line == null || kind == FileKind.markdown) &&
              (kind != FileKind.html ||
                  RegExp(
                    r'<(?:!doctype\s+html|html|body)\b',
                    caseSensitive: false,
                  ).hasMatch(text));
        }
      });
      final line = widget.line;
      if (line != null && line > 1) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _scroll.hasClients) {
            _scroll.jumpTo(
              ((line - 1) * 16.9).clamp(0.0, _scroll.position.maxScrollExtent),
            );
          }
        });
      }
    } catch (e) {
      if (!mounted) return;
      final message = e is RpcError ? e.detail : '無法讀取檔案，請稍後重試';
      if (more) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      } else {
        setState(() => _error = message);
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Widget _textBody() {
    if (_showPreview) {
      if (_preview.table case final table?) {
        return FileTableView(key: ObjectKey(table), tables: [table]);
      }
      if (_preview.blocks case final blocks?) {
        return DocumentTextView(
          label: 'HTML 閱讀模式 · 不執行指令碼或載入外部資源',
          blocks: blocks,
        );
      }
      if (_kind == FileKind.svg) {
        return ZoomableImage(
          controller: _transform,
          child: SvgPicture.string(
            _text,
            fit: BoxFit.contain,
            semanticsLabel: 'SVG 圖片，可雙指縮放、拖曳或點兩下放大',
            errorBuilder: (_, _, _) => Center(
              child: TextButton(
                onPressed: () => setState(() => _rendered = false),
                child: const Text('無法顯示 SVG，查看原始碼'),
              ),
            ),
          ),
        );
      }
    }
    final markdown = _kind == FileKind.markdown && _showPreview;
    final json = _showPreview ? _preview.pretty : null;
    final path = widget.path;
    return ContentScrollFrame(
      maxWidth: markdown ? 880 : double.infinity,
      padding: const EdgeInsets.all(8),
      builder: (context, padding) => ListView(
        controller: _scroll,
        padding: padding,
        children: [
          if (markdown)
            Padding(
              padding: const EdgeInsets.all(8),
              child: SelectionArea(
                child: Markdown(
                  _text,
                  client: widget.client,
                  basePath:
                      (RegExp(r'^[a-zA-Z]:[\\/]|^\\\\').hasMatch(path)
                              ? p.windows
                              : p.posix)
                          .dirname(path),
                ),
              ),
            )
          else
            CodeBlock(
              code: json ?? _text,
              language: json != null ? 'json' : languageForPath(path),
              lineNumbers: true,
              wrap: _wrap,
            ),
        ],
      ),
    );
  }

  Widget _body(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final kind = _kind;
    final path = widget.path;
    if (_error != null) {
      return Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(_error!, style: TextStyle(color: scheme.error)),
              TextButton(onPressed: _load, child: const Text('重試')),
            ],
          ),
        ),
      );
    }
    if (kind == null) return const Center(child: CircularProgressIndicator());
    if (kind == FileKind.image) {
      final client = widget.client;
      return ZoomableImage(
        controller: _transform,
        child: Image(
          image: bridgeImage(
            client.httpUri('/api/fs/raw', {'path': path}),
            client.authHeaders,
          ),
          fit: BoxFit.contain,
          errorBuilder: (_, _, _) =>
              FilePlaceholder(path: path, size: _size, message: '無法載入圖片'),
        ),
      );
    }
    if (!kind.hasSource) {
      return BinaryPreview(
        client: widget.client,
        kind: kind,
        path: path,
        size: _size,
        dataSaver: widget.dataSaver,
      );
    }
    if (!_truncated && _preview.warning == null) return _textBody();
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  _truncated
                      ? _atLimit
                            ? '已達 4 MB 預覽上限'
                            : '只顯示前 ${_text.length} 個字元'
                      : _preview.warning!,
                  style: TextStyle(
                    color: scheme.onSurfaceVariant,
                    fontSize: 12,
                  ),
                ),
              ),
              if (_truncated && !_atLimit)
                TextButton(
                  onPressed: _loading ? null : () => _load(more: true),
                  child: Text(_loading ? '載入中…' : '載入更多'),
                ),
            ],
          ),
        ),
        Expanded(child: _textBody()),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final path = widget.path;
    return Scaffold(
      appBar: AppBar(
        automaticallyImplyLeading: !widget.embedded,
        titleSpacing: 8,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              folderName(path),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            Text(
              path,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: scheme.outline),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: '下載檔案',
            icon: const Icon(Icons.download_rounded),
            onPressed: () => showFileExport(context, path: path),
          ),
          IconButton(
            tooltip: '分享檔案',
            icon: const Icon(Icons.ios_share_rounded),
            onPressed: () => showFileExport(
              context,
              path: path,
              action: FileExportAction.share,
            ),
          ),
          if (_canRender)
            IconButton(
              tooltip: _rendered
                  ? '顯示原始碼'
                  : _kind == FileKind.markdown
                  ? '顯示排版'
                  : '顯示預覽',
              icon: Icon(
                _rendered ? Icons.code_rounded : Icons.visibility_outlined,
              ),
              onPressed: () => setState(() => _rendered = !_rendered),
            ),
          if (_kind == FileKind.image ||
              (_showPreview && _kind == FileKind.svg))
            IconButton(
              tooltip: '重設縮放',
              icon: const Icon(Icons.fit_screen_rounded),
              onPressed: () => _transform.value = Matrix4.identity(),
            ),
          if (_kind?.hasSource == true &&
              (!_showPreview || _preview.pretty != null))
            IconButton(
              tooltip: _wrap ? '不自動換行' : '自動換行',
              icon: Icon(_wrap ? Icons.wrap_text_rounded : Icons.notes_rounded),
              onPressed: () => setState(() => _wrap = !_wrap),
            ),
        ],
      ),
      body: SafeArea(top: false, child: _body(context)),
    );
  }
}
