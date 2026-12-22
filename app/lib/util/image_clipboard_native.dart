import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/painting.dart' show decodeImageFromList;
import 'package:pasteboard/pasteboard.dart';

import 'image_clipboard.dart';

ImageClipboard createImageClipboard() => _NativeImageClipboard();

class _NativeImageClipboard implements ImageClipboard {
  @override
  bool get usesPasteEvents => false;

  @override
  Future<ImagePaste> read() async {
    var bytes = await Pasteboard.image;
    if (bytes == null || bytes.isEmpty) return const ImagePaste();
    // Windows pasteboard returns screenshots as BMP ("BM"). Convert only
    // those so supported formats, including animated images, pass through.
    if (bytes case [0x42, 0x4d, ...]) {
      final image = await decodeImageFromList(bytes);
      try {
        final png = await image.toByteData(format: ui.ImageByteFormat.png);
        if (png == null) {
          throw const FormatException('Cannot encode clipboard BMP');
        }
        bytes = Uint8List.sublistView(png);
      } finally {
        image.dispose();
      }
    }
    return ImagePaste(images: [ClipboardImage.fromBytes(bytes)]);
  }

  @override
  VoidCallback listen({
    required bool Function() canPaste,
    required void Function(Future<ImagePaste>) onPaste,
  }) => () {};
}
