import 'dart:io' show File;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';

import '../../data/file_download.dart';
import '../common/adaptive.dart';
import '../common/widgets.dart';

bool get supportsMediaPreview =>
    kIsWeb ||
    const {
      TargetPlatform.android,
      TargetPlatform.iOS,
      TargetPlatform.macOS,
    }.contains(defaultTargetPlatform);

/// The player only sees an app-local file or a browser Blob, never a paired
/// URL, auth headers or the remote computer's filesystem path.
VideoPlayerController localPlayer(DownloadedFile file) => kIsWeb
    ? VideoPlayerController.networkUrl(Uri.parse(file.path))
    : VideoPlayerController.file(File(file.path));

class MediaFileView extends StatefulWidget {
  const MediaFileView({
    super.key,
    required this.controller,
    required this.audio,
    required this.name,
    required this.size,
    required this.failure,
  });

  final VideoPlayerController controller;
  final bool audio;
  final String name;
  final int size;
  final Widget failure;

  @override
  State<MediaFileView> createState() => _MediaFileViewState();
}

class _MediaFileViewState extends State<MediaFileView> {
  double? _seek;
  bool _failed = false;

  String _time(Duration time) {
    String two(int n) => n.toString().padLeft(2, '0');
    final hours = time.inHours;
    return '${hours > 0 ? '$hours:' : ''}${two(time.inMinutes % 60)}:${two(time.inSeconds % 60)}';
  }

  Future<void> _control(Future<void> Function() action) async {
    try {
      await action();
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final theme = Theme.of(context);
    return ValueListenableBuilder(
      valueListenable: controller,
      builder: (context, value, _) {
        if (_failed || value.hasError) return widget.failure;
        final length = value.duration.inMilliseconds;
        final position = _seek?.round() ?? value.position.inMilliseconds;
        final controls = Row(
          children: [
            IconButton.filled(
              tooltip: value.isPlaying ? '暫停' : '播放',
              icon: Icon(
                value.isPlaying
                    ? Icons.pause_rounded
                    : Icons.play_arrow_rounded,
              ),
              onPressed: () => _control(
                value.isPlaying ? controller.pause : controller.play,
              ),
            ),
            Expanded(
              child: Slider(
                value: length > 0 ? (position / length).clamp(0, 1) : 0,
                semanticFormatterCallback: (fraction) =>
                    _time(Duration(milliseconds: (fraction * length).round())),
                onChanged: length <= 0
                    ? null
                    : (fraction) => setState(() => _seek = fraction * length),
                onChangeEnd: (fraction) {
                  setState(() => _seek = null);
                  _control(
                    () => controller.seekTo(
                      Duration(milliseconds: (fraction * length).round()),
                    ),
                  );
                },
              ),
            ),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 128),
              child: FittedBox(
                fit: BoxFit.scaleDown,
                child: Text(
                  '${_time(Duration(milliseconds: position))} / ${_time(value.duration)}',
                  style: theme.textTheme.labelMedium,
                ),
              ),
            ),
          ],
        );
        if (widget.audio) {
          return Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(24),
              child: ContentWidth(
                maxWidth: 480,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      Icons.graphic_eq_rounded,
                      size: 64,
                      color: theme.colorScheme.primary,
                    ),
                    const SizedBox(height: 16),
                    Text(
                      widget.name,
                      textAlign: TextAlign.center,
                      style: theme.textTheme.titleMedium,
                    ),
                    const SizedBox(height: 4),
                    Text(
                      formatBytes(widget.size),
                      style: theme.textTheme.bodySmall,
                    ),
                    const SizedBox(height: 20),
                    controls,
                  ],
                ),
              ),
            ),
          );
        }
        return Column(
          children: [
            Expanded(
              child: ColoredBox(
                color: Colors.black,
                child: Center(
                  child: AspectRatio(
                    aspectRatio: value.aspectRatio,
                    child: VideoPlayer(controller),
                  ),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
              child: controls,
            ),
          ],
        );
      },
    );
  }
}
