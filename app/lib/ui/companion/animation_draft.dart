import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/painting.dart';

import 'pet_motion.dart';

abstract interface class AvatarDraft {
  Uint8List get preview;
  String get setting;
  Map<String, dynamic> toJson();
}

/// Locally staged, metadata-free pixels. Never send an original file, a
/// provider response, or the previous pet to an image generation service.
class AnimationDraft implements AvatarDraft {
  const AnimationDraft._(this.preview, this._pixels, this.version, this.frameMs, [this.playOnIdle = false]);

  @override
  final Uint8List preview;

  @override
  String get setting => 'animation';

  final Uint8List _pixels;
  final int version;
  final int frameMs;
  final bool playOnIdle;

  static const maxGridBytes = 8 * 1024 * 1024;
  static const maxAtlasBytes = 16 * 1024 * 1024;

  AnimationDraft withFrameMs(int ms) => AnimationDraft._(preview, _pixels, version, ms.clamp(80, 300), playOnIdle);

  AnimationDraft withPlayOnIdle(bool enabled) => AnimationDraft._(preview, _pixels, version, frameMs, enabled);

  /// Called only when the user saves the settings, not when previewing.
  @override
  Map<String, dynamic> toJson() => {
    'width': atlasWidth,
    'height': atlasRows[version]! * cellHeight,
    'version': version,
    if (version == 3) 'frameMs': frameMs,
    if (version == 3 && playOnIdle) 'playOnIdle': true,
    'rgba': base64Encode(_pixels),
    'approved': true,
  };

  /// An exact atlas, or a single 4×2 grid of eight left-to-right frames.
  /// A grid either appends a new work track to the existing pet or creates
  /// a fresh pet with local motion variations from the first pose.
  static Future<AnimationDraft> decode(
    Uint8List bytes, {
    bool grid = false,
    ImageProvider? preserve,
    int frameMs = 125,
  }) async {
    if (bytes.length < 12 || bytes.length > (grid ? maxGridBytes : maxAtlasBytes)) throw const FormatException();
    final header = ByteData.sublistView(bytes);
    final png = header.getUint32(0) == 0x89504e47;
    final webp = header.getUint32(0) == 0x52494646 && header.getUint32(8) == 0x57454250;
    final jpeg = grid && header.getUint16(0) == 0xffd8;
    if (!png && !webp && !jpeg) throw const FormatException();
    // Some codecs silently return the first frame of an APNG.
    if (png) {
      for (var pos = 8; pos + 12 <= bytes.length;) {
        final chunk = header.getUint32(pos + 4);
        if (chunk == 0x6163544c) throw const FormatException(); // acTL
        if (chunk == 0x49444154) break; // IDAT
        pos += 12 + header.getUint32(pos);
      }
    }
    if (webp && bytes.length > 20 && header.getUint32(12) == 0x56503858 && bytes[20] & 2 != 0) {
      throw const FormatException(); // animated VP8X
    }

    final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    ui.ImageDescriptor? descriptor;
    ui.Codec? codec;
    ui.Image? image, base, sheet;
    try {
      descriptor = await ui.ImageDescriptor.encoded(buffer);
      final width = descriptor.width, height = descriptor.height;
      final version = grid ? 3 : atlasVersion(width, height);
      if (version == null ||
          width > 8192 ||
          height > 8192 ||
          width * height > 24000000 ||
          width < 128 ||
          height < 64 ||
          width % 4 != 0 ||
          height % 2 != 0) {
        throw const FormatException();
      }
      codec = await descriptor.instantiateCodec();
      if (codec.frameCount != 1) throw const FormatException();
      image = (await codec.getNextFrame()).image;
      if (image.width != width || image.height != height) throw const FormatException();
      if (grid) {
        if (preserve != null) base = await _readExisting(preserve);
        sheet = await _pack(image, base);
      }
      final result = sheet ?? image;
      final raw = await result.toByteData(format: ui.ImageByteFormat.rawStraightRgba);
      if (raw == null) throw const FormatException();
      final pixels = Uint8List.sublistView(raw);
      _checkFrames(pixels, version);
      final normalized = await result.toByteData(format: ui.ImageByteFormat.png);
      if (normalized == null) throw const FormatException();
      return AnimationDraft._(Uint8List.sublistView(normalized), pixels, version, frameMs);
    } finally {
      base?.dispose();
      sheet?.dispose();
      image?.dispose();
      codec?.dispose();
      descriptor?.dispose();
      buffer.dispose();
    }
  }
}

Future<ui.Image> _readExisting(ImageProvider provider) async {
  final stream = provider.resolve(ImageConfiguration.empty);
  final result = Completer<ui.Image>();
  final listener = ImageStreamListener(
    (info, _) {
      if (result.isCompleted) {
        info.dispose();
      } else {
        result.complete(info.image);
      }
    },
    onError: (error, _) {
      if (!result.isCompleted) result.completeError(error);
    },
  );
  stream.addListener(listener);
  try {
    return await result.future.timeout(const Duration(seconds: 20));
  } finally {
    stream.removeListener(listener);
  }
}

void _checkFrames(Uint8List pixels, int version) {
  for (var row = 0; row < atlasRows[version]!; row++) {
    for (var col = 0; col < frameCounts[row]; col++) {
      var visible = false;
      for (var y = row * cellHeight; y < (row + 1) * cellHeight && !visible; y++) {
        final start = (y * atlasWidth + col * cellWidth) * 4 + 3;
        for (var i = start; i < start + cellWidth * 4; i += 4) {
          if (pixels[i] != 0) {
            visible = true;
            break;
          }
        }
      }
      if (!visible) throw const FormatException('Empty animation frame');
    }
  }
}

Future<ui.Image> _pack(ui.Image grid, ui.Image? base) async {
  final baseVersion = base == null ? null : atlasVersion(base.width, base.height);
  if (base != null && baseVersion == null) throw const FormatException('Invalid base');
  final recorder = ui.PictureRecorder();
  final canvas = ui.Canvas(recorder);
  final paint = ui.Paint()..filterQuality = ui.FilterQuality.low;
  final w = grid.width / 4, h = grid.height / 2;
  ui.Rect source(int i) => ui.Rect.fromLTWH((i % 4) * w, (i ~/ 4) * h, w, h);

  void place(
    ui.Image image,
    ui.Rect src,
    ui.Rect cell, {
    double dx = 0,
    double dy = 0,
    double tilt = 0,
    double stretch = 1,
    double scale = 1,
  }) {
    final factor = math.min(cell.width / src.width, cell.height / src.height) * scale;
    canvas.save();
    canvas.clipRect(cell);
    canvas.translate(cell.center.dx + dx, cell.center.dy + dy);
    canvas.rotate(tilt);
    canvas.scale(factor, factor * stretch);
    canvas.drawImageRect(
      image,
      src,
      ui.Rect.fromCenter(center: ui.Offset.zero, width: src.width, height: src.height),
      paint,
    );
    canvas.restore();
  }

  // Keep previously rendered artwork pixel-for-pixel, except the old work
  // loop. Never treat the last two gaze rows as additional animation strips.
  final keep = base == null
      ? 0
      : baseVersion == 1
      ? 9
      : 11;
  if (base != null) {
    final area = ui.Rect.fromLTWH(0, 0, atlasWidth.toDouble(), (keep * cellHeight).toDouble());
    canvas.drawImageRect(base, area, area, ui.Paint());
  }
  final neutral = base == null ? source(0) : atlasCell(0, 0);
  for (var row = keep; row < 11; row++) {
    for (var col = 0; col < frameCounts[row]; col++) {
      final phase = col * math.pi * 2 / frameCounts[row];
      final wave = math.sin(phase);
      final lift = 1 - math.cos(phase);
      final direction = (row == 10 ? math.pi : 0) + phase / 2;
      final (dx, dy, tilt, stretch) = switch (row) {
        0 => (0.0, -lift, 0.0, 1 + .015 * lift),
        1 || 2 => ((row == 1 ? 1 : -1) * 8.0 * wave, -6 * wave.abs(), .08 * wave, 1.0),
        3 => (0.0, -3 * lift, .15 * wave, 1.0),
        4 => (0.0, 8 - 10 * lift, .04 * wave, 1 - .05 * math.cos(phase)),
        5 => (math.sin(phase * 3) * 8, 3 * lift, -.07 * lift, 1 - .04 * lift),
        6 => (5 * wave, 0.0, .07 * wave, 1.0),
        7 => (0.0, -5 * wave.abs(), .035 * wave, 1 + .03 * wave),
        8 => (-3 * lift, 2 * lift, -.06 * lift, 1.0),
        _ => (9 * math.sin(direction), -9 * math.cos(direction), .07 * math.sin(direction), 1.0),
      };
      place(base ?? grid, neutral, atlasCell(row, col), dx: dx, dy: dy, tilt: tilt, stretch: stretch, scale: .84);
    }
  }
  for (var i = 0; i < 8; i++) {
    place(grid, source(i), atlasCell(11, i));
  }
  final picture = recorder.endRecording();
  try {
    return await picture.toImage(atlasWidth, atlasRows[3]! * cellHeight);
  } finally {
    picture.dispose();
  }
}
