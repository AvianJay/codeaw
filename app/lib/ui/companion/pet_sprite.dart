import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';

import '../../app_state.dart';

/// What the companion is doing, mapped onto the Codex pet animation rows.
enum PetMood { idle, waving, jumping, failed, waiting, running, review }

class _Track {
  const _Track(this.row, this.frames, {this.loop = true});
  final int row;

  /// (column, duration in ms)
  final List<(int, int)> frames;
  final bool loop;
}

List<(int, int)> _frames(int count, int ms, int lastMs) =>
    [for (var i = 0; i < count; i++) (i, i == count - 1 ? lastMs : ms)];

/// Frame layout and timing of the Codex pet contract (codex-rs/tui/src/pets/model.rs):
/// 8 columns of 192×208 cells, one animation per row.
final Map<PetMood, _Track> _tracks = {
  PetMood.idle: const _Track(0, [(0, 1680), (1, 660), (2, 660), (3, 840), (4, 840), (5, 1920)]),
  PetMood.waving: _Track(3, _frames(4, 140, 280), loop: false),
  PetMood.jumping: _Track(4, _frames(5, 140, 280), loop: false),
  PetMood.failed: _Track(5, _frames(8, 140, 240)),
  PetMood.waiting: _Track(6, _frames(6, 150, 260)),
  PetMood.running: _Track(7, _frames(6, 120, 220)),
  PetMood.review: _Track(8, _frames(6, 150, 280), loop: false),
};

const _cellWidth = 192.0;
const _cellHeight = 208.0;

final _portraitId = RegExp(r'^codeaw-portrait-[0-9a-f]{64}$');
bool isSavedPortrait(String? id) => id != null && _portraitId.hasMatch(id);

/// An animated Codex pet, a static portrait, or the default cat face.
class PetSprite extends StatefulWidget {
  const PetSprite({super.key, this.petId, this.mood = PetMood.idle, this.size = 64, this.onTap, this.animate = true});
  final bool animate;
  final String? petId;
  final PetMood mood;
  final double size;
  final VoidCallback? onTap;

  @override
  State<PetSprite> createState() => _PetSpriteState();
}

class _PetSpriteState extends State<PetSprite> with SingleTickerProviderStateMixin {
  bool get _animated => widget.animate && widget.petId != null && !isSavedPortrait(widget.petId);
  ui.Image? _image;
  ImageStream? _stream;
  ImageStreamListener? _listener;
  String? _loaded;
  late final Ticker _ticker;
  Duration _started = Duration.zero;
  Duration _now = Duration.zero;
  PetMood _playing = PetMood.idle;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    _playing = widget.mood;
    _ticker = createTicker((elapsed) {
      _now = elapsed;
      final frame = _frame();
      if (frame != _lastFrame) setState(() {});
    });
    if (_animated) _ticker.start();
  }

  (int, int)? _lastFrame;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _load();
  }

  @override
  void didUpdateWidget(PetSprite old) {
    super.didUpdateWidget(old);
    if (_ticker.isActive != _animated) {
      _started = _now = Duration.zero;
      if (_animated) {
        _ticker.start();
      } else {
        _ticker.stop();
      }
    }
    if (old.petId != widget.petId) _load();
    if (old.mood != widget.mood) {
      _playing = widget.mood;
      _started = _now;
    }
  }

  void _load() {
    final id = widget.petId;
    if (id == _loaded) return;
    _loaded = id;
    _unlisten();
    _image?.dispose();
    _image = null;
    _failed = false;
    final api = AppScope.read(context).companion;
    if (id == null || id.isEmpty || api == null) return;
    final provider = NetworkImage(api.petUri(id).toString(), headers: api.client.authHeaders);
    final stream = provider.resolve(createLocalImageConfiguration(context));
    final listener = ImageStreamListener(
      (info, _) {
        if (!mounted) { info.dispose(); return; }
        _image?.dispose();
        setState(() => _image = info.image);
      },
      onError: (_, _) {
        if (mounted) setState(() => _failed = true);
      },
    );
    stream.addListener(listener);
    _stream = stream;
    _listener = listener;
  }

  void _unlisten() {
    if (_stream != null && _listener != null) _stream!.removeListener(_listener!);
    _stream = null;
    _listener = null;
  }

  /// (row, column) of the frame to show now.
  (int, int) _frame() {
    var track = _tracks[_playing]!;
    final total = track.frames.fold<int>(0, (a, f) => a + f.$2);
    var t = (_now - _started).inMilliseconds;
    if (!track.loop && t >= total) {
      // One-shot animations settle back to idle.
      _playing = PetMood.idle;
      _started = _now;
      track = _tracks[PetMood.idle]!;
      t = 0;
    }
    final idleTotal = track.frames.fold<int>(0, (a, f) => a + f.$2);
    var at = t % idleTotal;
    for (final f in track.frames) {
      if (at < f.$2) return _lastFrame = (track.row, f.$1);
      at -= f.$2;
    }
    return _lastFrame = (track.row, track.frames.last.$1);
  }

  @override
  void dispose() {
    _image?.dispose();
    _ticker.dispose();
    _unlisten();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final image = _image;
    final size = widget.size;
    Widget child;
    if (image == null) {
      final scheme = Theme.of(context).colorScheme;
      child = Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: BoxDecoration(color: scheme.primaryContainer, shape: BoxShape.circle),
        child: Text(_failed || widget.petId == null ? '🐱' : '', style: TextStyle(fontSize: size * .5)),
      );
    } else {
      final grid = image.width % _cellWidth == 0 && image.height % _cellHeight == 0 && image.width >= _cellWidth * 8;
      final rows = grid ? image.height ~/ _cellHeight : 0;
      var (row, column) = _animated ? _frame() : (0, 0);
      if (row >= rows) (row, column) = (0, 0);
      child = SizedBox(
        width: size * _cellWidth / _cellHeight,
        height: size,
        child: CustomPaint(painter: _SpritePainter(image, grid ? Rect.fromLTWH(column * _cellWidth, row * _cellHeight, _cellWidth, _cellHeight) : null)),
      );
    }
    return Semantics(
      label: '夥伴',
      image: true,
      child: widget.onTap == null ? child : GestureDetector(onTap: widget.onTap, child: child),
    );
  }
}

class _SpritePainter extends CustomPainter {
  _SpritePainter(this.image, this.source);
  final ui.Image image;
  final Rect? source;

  @override
  void paint(Canvas canvas, Size size) {
    final src = source ?? Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble());
    final scale = (size.width / src.width) < (size.height / src.height) ? size.width / src.width : size.height / src.height;
    final w = src.width * scale, h = src.height * scale;
    final dst = Rect.fromLTWH((size.width - w) / 2, (size.height - h) / 2, w, h);
    canvas.drawImageRect(image, src, dst, Paint()..filterQuality = FilterQuality.medium);
  }

  @override
  bool shouldRepaint(_SpritePainter old) => old.image != image || old.source != source;
}
