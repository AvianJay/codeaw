import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';

import '../../acp/jsonrpc.dart';
import '../../data/archive_preview.dart';
import '../../data/bridge_client.dart';
import '../../data/file_download.dart';
import '../../data/file_download_web.dart'
    if (dart.library.io) '../../data/file_download_io.dart'
    as platform;
import '../../data/file_kind.dart';
import '../../data/models.dart';
import '../common/widgets.dart';
import 'document_view.dart';
import 'file_export.dart';
import 'media_view.dart';
import 'table_view.dart';

const _mib = 1024 * 1024;

/// Reuse the existing paired, pinned and cancellable file transfer. Don't
/// treat the (possibly truncated) text from fs/read as the document bytes.
class BinaryPreview extends StatefulWidget {
  const BinaryPreview({
    super.key,
    required this.client,
    required this.kind,
    required this.path,
    required this.size,
    required this.dataSaver,
  });
  final BridgeClient client;
  final FileKind kind;
  final String path;
  final int size;
  final bool dataSaver;

  @override
  State<BinaryPreview> createState() => _BinaryPreviewState();
}

class _BinaryPreviewState extends State<BinaryPreview> {
  CancelToken? _active;
  int _received = 0;
  String? _error;
  Uint8List? _pdf;
  ArchivePreview? _archive;
  DownloadedFile? _media;
  VideoPlayerController? _player;

  int get _limit => switch (widget.kind) {
    FileKind.pdf => 32 * _mib,
    FileKind.audio || FileKind.video => 256 * _mib,
    _ => 16 * _mib,
  };

  String? get _unavailable {
    if (!widget.kind.useDownload) return '無法在 App 預覽';
    if (widget.kind.isMedia && !supportsMediaPreview) return '此平台不支援影音預覽';
    if (widget.size <= 0) return '空的檔案';
    if (widget.size > _limit) return '超過 ${_limit ~/ _mib} MB 預覽上限';
    return null;
  }

  @override
  void initState() {
    super.initState();
    if (_unavailable == null &&
        !widget.dataSaver &&
        !widget.kind.isMedia &&
        widget.size <= 4 * _mib) {
      _load();
    }
  }

  @override
  void dispose() {
    _active?.cancel();
    unawaited(_release(_player, _media));
    super.dispose();
  }

  Future<void> _release(
    VideoPlayerController? player,
    DownloadedFile? file,
  ) async {
    try {
      await player?.dispose().timeout(const Duration(seconds: 5));
    } catch (_) {
      // Still release the temporary file if the platform decoder failed.
    }
    try {
      await file?.dispose();
    } catch (_) {
      // A revoked Blob or an already-removed OS cache file is no longer usable.
    }
  }

  void _cancel() {
    _active?.cancel();
    setState(() => _active = null);
  }

  Future<void> _load() async {
    final token = CancelToken();
    setState(() {
      _active = token;
      _received = 0;
      _error = null;
    });
    var lastProgress = 0;
    var tooLarge = false;
    final limit = _limit;
    DownloadedFile? file;
    VideoPlayerController? player;
    try {
      if (widget.client.authHeaders.isEmpty) throw StateError('尚未驗證 Bridge');
      file = await widget.client.downloadFile(
        widget.path,
        name: folderName(widget.path),
        cancel: token,
        onProgress: (received, total) {
          if (!mounted || token.isCancelled) return;
          // The file on disk could have changed since the metadata request.
          if (received > limit || (total ?? 0) > limit) {
            tooLarge = true;
            token.cancel();
            return;
          }
          final now = DateTime.now().millisecondsSinceEpoch;
          if (received == total || now - lastProgress >= 100) {
            lastProgress = now;
            setState(() => _received = received);
          }
        },
      );
      checkDownloadCancelled(token);
      if (file.size > limit) {
        tooLarge = true;
        throw DownloadCancelled();
      }
      if (widget.kind.isMedia) {
        player = localPlayer(file);
        await Future.any([
          player.initialize(),
          token.whenCancelled,
        ]).timeout(const Duration(seconds: 20));
        checkDownloadCancelled(token);
        _media = file;
        _player = player;
        file = null;
        player = null;
      } else {
        final bytes = await platform.readDownloadBytes(file);
        checkDownloadCancelled(token);
        if (widget.kind == FileKind.pdf) {
          _pdf = bytes;
        } else {
          final preview = await compute(readArchivePreview, (
            bytes: bytes,
            kind: widget.kind,
          ));
          checkDownloadCancelled(token);
          _archive = preview;
        }
      }
    } catch (_) {
      if (mounted && _active == token) {
        _error = tooLarge
            ? '超過 ${_limit ~/ _mib} MB 預覽上限'
            : file == null
            ? '載入失敗，請檢查連線後重試'
            : widget.kind.isMedia
            ? '無法播放，請確認裝置支援此格式'
            : '無法預覽，檔案可能已加密、損毀或內容過大';
      }
    } finally {
      if (mounted && _active == token) setState(() => _active = null);
      await _release(player, file);
    }
  }

  @override
  Widget build(BuildContext context) {
    FilePlaceholder fallback(String message) =>
        FilePlaceholder(path: widget.path, size: widget.size, message: message);
    if (_active != null) {
      final progress = (_received / widget.size).clamp(0.0, 1.0);
      return Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: SizedBox(
            width: 320,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                LinearProgressIndicator(value: progress == 1 ? null : progress),
                const SizedBox(height: 12),
                Text(
                  progress == 1
                      ? '正在準備預覽…'
                      : '載入預覽 ${(progress * 100).round()}% · ${formatBytes(_received)} / ${formatBytes(widget.size)}',
                ),
                TextButton(onPressed: _cancel, child: const Text('取消載入')),
              ],
            ),
          ),
        ),
      );
    }
    if (_pdf case final bytes?) {
      return PdfFileView(
        bytes: bytes,
        failure: fallback('無法預覽 PDF，檔案可能已加密或損毀'),
      );
    }
    if (_player case final player?) {
      return MediaFileView(
        controller: player,
        audio: widget.kind == FileKind.audio,
        name: _media!.name,
        size: _media!.size,
        failure: fallback('無法播放，請確認裝置支援此格式'),
      );
    }
    return switch (_archive) {
      ZipListing listing => ZipListView(listing: listing),
      Workbook workbook => FileTableView(
        tables: workbook.sheets,
        limited: workbook.limited,
      ),
      OfficeText doc => DocumentTextView(
        label: '文字預覽 · 不含圖片與原始版面${doc.limited ? ' · 僅顯示部分內容' : ''}',
        blocks: doc.blocks,
      ),
      null => FilePlaceholder(
        path: widget.path,
        size: widget.size,
        message: _error ?? _unavailable ?? '載入完整檔案後即可預覽',
        action: _unavailable != null
            ? null
            : FilledButton.icon(
                onPressed: _load,
                icon: Icon(
                  _error != null
                      ? Icons.refresh_rounded
                      : Icons.visibility_outlined,
                ),
                label: Text(
                  _error != null
                      ? '重試預覽'
                      : switch (widget.kind) {
                          FileKind.audio => '載入音訊',
                          FileKind.video => '載入影片',
                          _ => '載入預覽',
                        },
                ),
              ),
      ),
    };
  }
}

class FilePlaceholder extends StatelessWidget {
  const FilePlaceholder({
    super.key,
    required this.path,
    required this.size,
    required this.message,
    this.action,
  });
  final String path;
  final int size;
  final String message;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(fileIcon(path), size: 56, color: scheme.primary),
            const SizedBox(height: 16),
            Text(folderName(path), textAlign: TextAlign.center),
            const SizedBox(height: 8),
            Text(
              '${formatBytes(size)} · $message',
              textAlign: TextAlign.center,
              style: TextStyle(color: scheme.onSurfaceVariant),
            ),
            const SizedBox(height: 20),
            if (action != null) ...[action!, const SizedBox(height: 12)],
            Wrap(
              spacing: 12,
              runSpacing: 8,
              alignment: WrapAlignment.center,
              children: [
                OutlinedButton.icon(
                  onPressed: () => showFileExport(context, path: path),
                  icon: const Icon(Icons.download_rounded),
                  label: const Text('下載檔案'),
                ),
                OutlinedButton.icon(
                  onPressed: () => showFileExport(
                    context,
                    path: path,
                    action: FileExportAction.share,
                  ),
                  icon: const Icon(Icons.ios_share_rounded),
                  label: const Text('分享檔案'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
