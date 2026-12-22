@TestOn('vm')
library;

import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:codeaw/util/image_clipboard.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('pasteboard');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  void mockImage(Uint8List? bytes) {
    messenger.setMockMethodCallHandler(channel, (call) async {
      expect(call.method, 'image');
      if (!Platform.isWindows || bytes == null) return bytes;
      // On Windows the plugin returns a temporary file, not the bytes.
      final dir = await Directory.systemTemp.createTemp('codeaw-paste-');
      addTearDown(() => dir.delete(recursive: true));
      final file = await File('${dir.path}/clipboard.bmp').writeAsBytes(bytes);
      return file.path;
    });
  }

  tearDown(() => messenger.setMockMethodCallHandler(channel, null));

  test('Windows clipboard bitmaps become opaque PNG attachments', () async {
    // Two pixels (red, green) in a 32-bit BI_RGB BMP with unused alpha bytes.
    mockImage(
      base64Decode(
        'Qk0+AAAAAAAAADYAAAAoAAAAAgAAAAEAAAABACAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAA=',
      ),
    );
    final attachment = (await ImageClipboard().read()).images.single;
    expect(attachment.mimeType, 'image/png');
    expect(ClipboardImage.fromBytes(attachment.bytes).mimeType, 'image/png');
    final codec = await ui.instantiateImageCodec(attachment.bytes);
    addTearDown(codec.dispose);
    final image = (await codec.getNextFrame()).image;
    addTearDown(image.dispose);
    final pixels = await image.toByteData();
    expect(Uint8List.sublistView(pixels!), [255, 0, 0, 255, 0, 255, 0, 255]);
  });

  test('supported clipboard images keep their original bytes', () async {
    final gif = base64Decode(
      'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
    );
    mockImage(gif);
    final attachment = (await ImageClipboard().read()).images.single;
    expect(attachment.mimeType, 'image/gif');
    expect(attachment.bytes, gif);
  });

  test('a clipboard without an image allows ordinary text paste', () async {
    mockImage(null);
    expect((await ImageClipboard().read()).images, isEmpty);
  });
}
