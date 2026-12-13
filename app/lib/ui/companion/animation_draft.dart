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
  static const maxGeneratedBytes = 16 * 1024 * 1024;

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
  /// A grid replaces just the selected track. Preserve all other artwork,
  /// or build the remaining tracks locally from the first pose.
  static Future<AnimationDraft> decode(
    Uint8List bytes, {
    bool grid = false,
    ImageProvider? preserve,
    int frameMs = 125,
    bool playOnIdle = false,
    PetMood target = PetMood.working,
  }) async {
    if (bytes.length < 12 || bytes.length > (grid ? maxGeneratedBytes : maxAtlasBytes)) {
      throw const FormatException('Invalid image size');
    }
    final header = ByteData.sublistView(bytes);
    final png = header.getUint32(0) == 0x89504e47;
    final webp = header.getUint32(0) == 0x52494646 && header.getUint32(8) == 0x57454250;
    final jpeg = grid && header.getUint16(0) == 0xffd8;
    if (!png && !webp && !jpeg) throw const FormatException();
    // Some codecs silently return the first frame of an APNG.
    if (png) {
      for (var pos = 8; pos + 12 <= bytes.length;) {
        final chunk = header.getUint32(pos + 4);
        if (chunk == 0x6163544c) throw const FormatException('Animated input'); // acTL
        if (chunk == 0x49444154) break; // IDAT
        pos += 12 + header.getUint32(pos);
      }
    }
    if (webp && bytes.length > 20 && header.getUint32(12) == 0x56503858 && bytes[20] & 2 != 0) {
      throw const FormatException('Animated input'); // animated VP8X
    }

    final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    ui.ImageDescriptor? descriptor;
    ui.Codec? codec;
    ui.Image? image, base, sheet;
    try {
      descriptor = await ui.ImageDescriptor.encoded(buffer);
      final width = descriptor.width, height = descriptor.height;
      var version = grid ? 3 : atlasVersion(width, height);
      if (version == null || width > 8192 || height > 8192 || width * height > 24000000 || width < 128 || height < 64) {
        throw const FormatException('Invalid image size');
      }
      // Downsample large grids before looking at pixels. Full atlases keep
      // their exact native dimensions; don't inflate small generated frames.
      final scale = grid
          ? math.max(
              math.max(128 / width, 64 / height),
              math.min(1.0, math.min(8 * cellWidth / width, 4 * cellHeight / height)),
            )
          : 1.0;
      final decodedWidth = (width * scale).round(), decodedHeight = (height * scale).round();
      codec = await descriptor.instantiateCodec(targetWidth: decodedWidth, targetHeight: decodedHeight);
      if (codec.frameCount != 1) throw const FormatException('Animated input');
      image = (await codec.getNextFrame()).image;
      if (image.width != decodedWidth || image.height != decodedHeight) throw const FormatException();
      final targetRow = grid ? _targetRow(target) : -1;
      int? keptRows;
      if (grid) {
        // Check even the beats a shorter row will skip before accepting a sheet.
        await _checkGrid(image);
        int? baseVersion;
        if (preserve != null) {
          try {
            base = await _readExisting(preserve);
          } catch (_) {
            throw const AnimationBaseException();
          }
          baseVersion = atlasVersion(base.width, base.height);
          if (baseVersion == null) throw const AnimationBaseException();
          keptRows = atlasRows[baseVersion]!;
        }
        version = target == PetMood.working ? 3 : (baseVersion ?? 2);
        sheet = await _pack(image, base, keptRows ?? 0, version, targetRow);
      }
      final result = sheet ?? image;
      final raw = await result.toByteData(format: ui.ImageByteFormat.rawStraightRgba);
      if (raw == null) throw const FormatException();
      final pixels = Uint8List.sublistView(raw);
      _checkFrames(pixels, version, keptRows, targetRow);
      final normalized = await result.toByteData(format: ui.ImageByteFormat.png);
      if (normalized == null) throw const FormatException();
      return AnimationDraft._(
        Uint8List.sublistView(normalized),
        pixels,
        version,
        frameMs.clamp(80, 300),
        version == 3 && playOnIdle && (!grid || target != PetMood.idle),
      );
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

/// A failed or incomplete source atlas can be retried locally without
/// requesting another billable grid. Never expose an image URL or headers.
class AnimationBaseException extends FormatException {
  const AnimationBaseException() : super('Could not read original atlas');
}

ui.Rect _source(int width, int height, int index) {
  final col = index % 4, row = index ~/ 4;
  // Odd-sized outputs can occur after a provider downscales a generation.
  // Round the shared cell boundaries, not each cell's size independently.
  return ui.Rect.fromLTRB(
    (col * width / 4).roundToDouble(),
    (row * height / 2).roundToDouble(),
    ((col + 1) * width / 4).roundToDouble(),
    ((row + 1) * height / 2).roundToDouble(),
  );
}

bool _visible(Uint8List pixels, int width, ui.Rect cell) {
  for (var y = cell.top.toInt(); y < cell.bottom; y++) {
    final start = (y * width + cell.left.toInt()) * 4 + 3;
    final end = start + cell.width.toInt() * 4;
    for (var i = start; i < end; i += 4) {
      if (pixels[i] != 0) return true;
    }
  }
  return false;
}

Future<void> _checkGrid(ui.Image image) async {
  final data = await image.toByteData(format: ui.ImageByteFormat.rawRgba);
  if (data == null) throw const FormatException();
  final pixels = Uint8List.sublistView(data);
  for (var i = 0; i < 8; i++) {
    if (!_visible(pixels, image.width, _source(image.width, image.height, i))) {
      throw const FormatException('Empty animation frame');
    }
  }
}

void _checkFrames(Uint8List pixels, int version, int? keptRows, int targetRow) {
  for (var row = 0; row < atlasRows[version]!; row++) {
    for (var col = 0; col < frameCounts[row]; col++) {
      if (_visible(pixels, atlasWidth, atlasCell(row, col))) continue;
      if (keptRows != null && row < keptRows && row != targetRow) throw const AnimationBaseException();
      throw const FormatException('Empty animation frame');
    }
  }
}

int _targetRow(PetMood target) => switch (target) {
  PetMood.working => 11,
  PetMood.look || PetMood.thinking => throw const FormatException('Unsupported animation track'),
  _ => target.row,
};

Future<ui.Image> _pack(ui.Image grid, ui.Image? base, int keep, int version, int targetRow) async {
  final recorder = ui.PictureRecorder();
  final canvas = ui.Canvas(recorder);
  final paint = ui.Paint()..filterQuality = ui.FilterQuality.low;
  ui.Rect source(int i) => _source(grid.width, grid.height, i);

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

  // Copy untouched tracks at native resolution. Clear the selected strip
  // before painting it, or transparent pixels would show the old character.
  if (base != null) {
    final area = ui.Rect.fromLTWH(0, 0, atlasWidth.toDouble(), (keep * cellHeight).toDouble());
    canvas.drawImageRect(base, area, area, ui.Paint());
    canvas.drawRect(
      ui.Rect.fromLTWH(0, (targetRow * cellHeight).toDouble(), atlasWidth.toDouble(), cellHeight.toDouble()),
      ui.Paint()..blendMode = ui.BlendMode.clear,
    );
  }
  final neutral = base == null ? source(0) : atlasCell(0, 0);
  for (var row = keep; row < 11; row++) {
    if (row == targetRow) continue;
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
  final count = frameCounts[targetRow];
  for (var i = 0; i < count; i++) {
    // Sample a complete loop, not a truncated prefix, when a legacy track
    // has only four, five or six frames.
    place(grid, source((i * 8 / count).round()), atlasCell(targetRow, i));
  }
  final picture = recorder.endRecording();
  try {
    return await picture.toImage(atlasWidth, atlasRows[version]! * cellHeight);
  } finally {
    picture.dispose();
  }
}
