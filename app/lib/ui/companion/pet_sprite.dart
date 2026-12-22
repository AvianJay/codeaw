import 'dart:async';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../../data/bridge_image.dart';
import 'pet_motion.dart';

export 'pet_motion.dart' show PetMood;

final _portraitId = RegExp(r'^codeaw-portrait-[0-9a-f]{64}$');
final _animationId = RegExp(r'^codeaw-animation-[0-9a-f]{64}$');
bool isSavedPortrait(String? id) => id != null && _portraitId.hasMatch(id);
bool isSavedAnimation(String? id) => id != null && _animationId.hasMatch(id);

ImageProvider petProvider(CompanionApi api, String id) =>
    bridgeImage(api.petUri(id), api.client.authHeaders);

/// One sprite renderer for the live companion, the static list avatar and
/// unsaved, in-memory artwork. Never tick per video frame for a 1–12 fps pet.
class PetSprite extends StatefulWidget {
  const PetSprite({
    super.key,
    this.petId,
    this.preview,
    this.mood = PetMood.idle,
    this.size = 64,
    this.onTap,
    this.animate = true,
    this.performing = false,
    this.holdPose = false,
    this.controls = false,
    this.frameMs,
    this.onFrameMsChanged,
    this.playOnIdle,
    this.onPlayOnIdleChanged,
  });

  final bool animate;
  final bool performing;
  final bool holdPose;
  final String? petId;
  final Uint8List? preview;
  final PetMood mood;
  final double size;
  final VoidCallback? onTap;
  final bool controls;
  final int? frameMs;
  final ValueChanged<int>? onFrameMsChanged;
  final bool? playOnIdle;
  final ValueChanged<bool>? onPlayOnIdleChanged;

  @override
  State<PetSprite> createState() => _PetSpriteState();
}

class _PetSpriteState extends State<PetSprite> with WidgetsBindingObserver {
  ui.Image? _image;
  ImageStream? _stream;
  ImageStreamListener? _listener;
  CompanionApi? _api;
  Timer? _timer;
  int? _version;
  int? _look;
  int _index = 0;
  late PetMood _playing = widget.mood;
  bool _failed = false;
  bool _paused = false;
  bool _reduceMotion = false;
  bool _visible = false;
  bool _foreground = true;
  CompanionInfo? get _saved => widget.petId != null && widget.petId == _api?.info?.petId ? _api?.info : null;
  int get _frameMs => widget.frameMs ?? _saved?.animationFrameMs ?? 125;
  bool get _idleLoop => _version == 3 && (widget.playOnIdle ?? _saved?.animationPlayOnIdle ?? false);

  // Override playback only. Original idle cells and pointer gaze remain intact.
  PetMood _track(PetMood mood) => !widget.performing && _idleLoop && mood == PetMood.idle ? PetMood.working : mood;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final state = WidgetsBinding.instance.lifecycleState;
    _foreground = state == null || state == AppLifecycleState.resumed;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    _schedule();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final api = context.dependOnInheritedWidgetOfExactType<AppScope>()?.notifier?.companion;
    _visible = TickerMode.valuesOf(context).enabled;
    _reduceMotion = MediaQuery.disableAnimationsOf(context);
    if (_reduceMotion) _look = null;
    if (!identical(api, _api) || _stream == null && widget.preview != null) {
      _api = api;
      _load();
    }
    _schedule();
  }

  @override
  void didUpdateWidget(PetSprite old) {
    super.didUpdateWidget(old);
    if (old.petId != widget.petId || old.preview != widget.preview) {
      _load();
    } else if (old.mood != widget.mood || old.animate != widget.animate || old.holdPose != widget.holdPose) {
      _start(widget.mood);
    } else if (old.playOnIdle != widget.playOnIdle && _playing == PetMood.idle) {
      _start(_playing);
    } else if (old.frameMs != widget.frameMs) {
      _timer?.cancel();
      _schedule();
    }
  }

  void _load() {
    _unlisten();
    _image?.dispose();
    _image = null;
    _version = null;
    _failed = false;
    _start(widget.mood);
    final id = widget.petId;
    final api = _api;
    final bytes = widget.preview;
    final ImageProvider provider;
    if (bytes != null) {
      provider = MemoryImage(bytes);
    } else if (id != null && id.isNotEmpty && api != null) {
      provider = petProvider(api, id);
    } else {
      return;
    }
    final stream = _stream = provider.resolve(createLocalImageConfiguration(context));
    final listener = _listener = ImageStreamListener(
      (info, _) {
        if (!mounted || _stream != stream) {
          info.dispose();
          return;
        }
        _image?.dispose();
        setState(() {
          _image = info.image;
          _version = isSavedPortrait(id) ? null : atlasVersion(info.image.width, info.image.height);
          _failed = false;
        });
        _schedule();
      },
      onError: (_, _) {
        if (mounted && _stream == stream) {
          _timer?.cancel();
          setState(() => _failed = true);
        }
      },
    );
    stream.addListener(listener);
  }

  void _unlisten() {
    if (_stream != null && _listener != null) _stream!.removeListener(_listener!);
    _stream = null;
    _listener = null;
  }

  void _start(PetMood mood) {
    _playing = mood;
    _index = 0;
    _paused = false;
    _look = null;
    _timer?.cancel();
    _timer = null;
    _schedule();
  }

  void _schedule() {
    final version = _version;
    if (version == null ||
        _paused ||
        !_visible ||
        !_foreground ||
        _reduceMotion ||
        !widget.animate ||
        _look != null ||
        _failed) {
      _timer?.cancel();
      _timer = null;
      return;
    }
    if (_timer?.isActive ?? false) return;
    final track = _track(_playing);
    _index %= track.count(version);
    final interval = widget.performing ? const Duration(milliseconds: 125) : track.duration(_index, version, _frameMs);
    _timer = Timer(interval, () {
      if (!mounted) return;
      setState(() {
        _index = (_index + 1) % _track(_playing).count(version);
        if (_index == 0 && !widget.controls && !widget.performing) {
          if (_playing.once) {
            _playing = PetMood.idle;
          } else if (!widget.holdPose && version == 3 && (_playing == PetMood.thinking || _playing == PetMood.running)) {
            // Show the user-drawn work cycle even on long inference-only turns.
            _playing = PetMood.working;
          }
        }
      });
      _schedule();
    });
  }

  void _gaze(Offset? point) {
    final size = widget.size;
    final direction = point == null ? null : lookDirection(point - Offset(size / 2, size / 2), size / 2);
    if (direction == _look) return;
    setState(() => _look = direction);
    _schedule();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    _unlisten();
    _image?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final image = _image;
    final size = widget.size;
    final version = _version;
    final label = widget.onTap != null ? '夥伴頭像設定' : '夥伴';
    Widget child;
    if (image == null) {
      final scheme = Theme.of(context).colorScheme;
      child = Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: BoxDecoration(color: scheme.primaryContainer, shape: BoxShape.circle),
        child: _failed || widget.petId == null
            ? Icon(Icons.smart_toy_outlined, size: size * .5, color: scheme.onPrimaryContainer)
            : null,
      );
    } else {
      final source = version == null
          ? null
          : !widget.animate
          ? atlasCell(0, 0)
          : _look == null
          ? _track(_playing).source(_index, version)
          : PetMood.look.source(_look!, version);
      child = RepaintBoundary(
        child: CustomPaint(size: Size.square(size), painter: PetPainter(image, source)),
      );
      if ((version ?? 0) >= 2 && !_reduceMotion && widget.animate && !_paused && _playing == PetMood.idle) {
        child = MouseRegion(
          onHover: (e) => _gaze(e.localPosition),
          onExit: (_) => _gaze(null),
          child: Listener(
            behavior: HitTestBehavior.opaque,
            onPointerDown: (e) => _gaze(e.localPosition),
            onPointerMove: (e) => _gaze(e.localPosition),
            onPointerUp: (_) => _gaze(null),
            onPointerCancel: (_) => _gaze(null),
            child: child,
          ),
        );
      }
    }
    final sprite = Semantics(
      label: label,
      image: true,
      button: widget.onTap != null,
      child: widget.onTap == null ? child : GestureDetector(onTap: widget.onTap, child: child),
    );
    if (!widget.controls) return sprite;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        sprite,
        if (_failed || image != null && version == null) const Text('無法載入動作，請檢查圖集。'),
        if (version != null) ..._controls(version),
      ],
    );
  }

  List<Widget> _controls(int version) {
    final count = _track(_playing).count(version);
    void step(int delta) {
      setState(() {
        _paused = true;
        _look = null;
        _index = (_index + delta) % count;
      });
      _schedule();
    }

    return [
      DropdownButton<PetMood>(
        isExpanded: true,
        value: _playing,
        items: [
          for (final mood in PetMood.values)
            if (mood != PetMood.look || version >= 2)
              DropdownMenuItem(value: mood, child: Text('${mood.label} · ${_track(mood).count(version)} 格')),
        ],
        onChanged: (mood) {
          if (mood != null) setState(() => _start(mood));
        },
      ),
      Wrap(
        alignment: WrapAlignment.center,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          IconButton(tooltip: '上一格', onPressed: () => step(-1), icon: const Icon(Icons.skip_previous_rounded)),
          if (!_reduceMotion)
            IconButton(
              tooltip: _paused ? '播放' : '暫停',
              onPressed: () {
                setState(() {
                  _paused = !_paused;
                  _look = null;
                });
                _schedule();
              },
              icon: Icon(_paused ? Icons.play_arrow_rounded : Icons.pause_rounded),
            ),
          IconButton(tooltip: '下一格', onPressed: () => step(1), icon: const Icon(Icons.skip_next_rounded)),
          Text('${_index + 1} / $count'),
        ],
      ),
      if (_reduceMotion) const Text('已減少動態效果，可逐格預覽。'),
      if (version >= 2 && _playing == PetMood.idle && !_reduceMotion) const Text('在頭像上移動手指或滑鼠，試試 16 個方向。'),
      if (version == 3 && widget.onPlayOnIdleChanged != null)
        CheckboxListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text('待機時也播放這組工作動作'),
          subtitle: const Text('保留原本的待機與環視圖格。'),
          value: _idleLoop,
          onChanged: (value) => widget.onPlayOnIdleChanged!(value == true),
        ),
      if (version == 3 && widget.onFrameMsChanged != null && _playing == PetMood.working) ...[
        Text('工作動作 · 每格 $_frameMs 毫秒'),
        Slider(
          min: 80,
          max: 300,
          divisions: 44,
          value: _frameMs.toDouble(),
          onChanged: (value) => widget.onFrameMsChanged!(value.round()),
        ),
      ],
    ];
  }
}

class PetPainter extends CustomPainter {
  PetPainter(this.image, this.source);
  final ui.Image image;
  final Rect? source;

  @override
  void paint(Canvas canvas, Size size) {
    final src = source ?? Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble());
    final scale = (size.width / src.width) < (size.height / src.height)
        ? size.width / src.width
        : size.height / src.height;
    final w = src.width * scale, h = src.height * scale;
    final dst = Rect.fromLTWH((size.width - w) / 2, (size.height - h) / 2, w, h);
    canvas.drawImageRect(image, src, dst, Paint()..filterQuality = FilterQuality.medium);
  }

  @override
  bool shouldRepaint(PetPainter old) => old.image != image || old.source != source;
}
