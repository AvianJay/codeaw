import 'package:flutter/material.dart';

Future<void> showImagePreview(BuildContext context, ImageProvider provider) {
  FocusManager.instance.primaryFocus?.unfocus();
  return showDialog<void>(
    context: context,
    builder: (_) => _ImagePreview(provider: provider),
  );
}

class _ImagePreview extends StatefulWidget {
  const _ImagePreview({required this.provider});
  final ImageProvider provider;
  @override
  State<_ImagePreview> createState() => _ImagePreviewState();
}

class _ImagePreviewState extends State<_ImagePreview> {
  final _transform = TransformationController();

  @override
  void dispose() {
    _transform.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Dialog.fullscreen(
    child: Scaffold(
      appBar: AppBar(
        title: const Text('圖片'),
        leading: IconButton(
          tooltip: '關閉',
          icon: const Icon(Icons.close),
          onPressed: () => Navigator.pop(context),
        ),
        actions: [
          IconButton(
            tooltip: '放大或還原',
            icon: const Icon(Icons.zoom_in_rounded),
            onPressed: () {
              final size = MediaQuery.sizeOf(context);
              ZoomableImage.toggle(
                _transform,
                Offset(size.width / 2, (size.height - kToolbarHeight) / 2),
              );
            },
          ),
          IconButton(
            tooltip: '重設縮放',
            icon: const Icon(Icons.fit_screen_rounded),
            onPressed: () => _transform.value = Matrix4.identity(),
          ),
        ],
      ),
      body: SafeArea(
        child: ZoomableImage(
          controller: _transform,
          child: Image(
            image: widget.provider,
            fit: BoxFit.contain,
            semanticLabel: '圖片，可雙指縮放、拖曳或點兩下放大',
            errorBuilder: (_, _, _) => const Center(child: Text('無法載入圖片')),
          ),
        ),
      ),
    ),
  );
}

/// Same pinch, pan and double-tap behavior for raster and vector file views.
class ZoomableImage extends StatelessWidget {
  const ZoomableImage({
    super.key,
    required this.controller,
    required this.child,
  });
  final TransformationController controller;
  final Widget child;

  static void toggle(TransformationController controller, Offset point) {
    controller.value = controller.value.getMaxScaleOnAxis() > 1
        ? Matrix4.identity()
        : (Matrix4.diagonal3Values(2, 2, 1)
            ..setTranslationRaw(-point.dx, -point.dy, 0));
  }

  @override
  Widget build(BuildContext context) {
    var tap = Offset.zero;
    return GestureDetector(
      onDoubleTapDown: (details) => tap = details.localPosition,
      onDoubleTap: () => toggle(controller, tap),
      child: InteractiveViewer(
        transformationController: controller,
        maxScale: 8,
        child: SizedBox.expand(child: child),
      ),
    );
  }
}
