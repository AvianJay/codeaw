import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'pet_pose.dart';
import 'pet_sprite.dart';

/// One-shot expressions interrupt, but do not extend, a live turn's pose.
/// A pose never replaces the real status text or overrides a blocking state.
class PetPerformance extends StatefulWidget {
  const PetPerformance({
    super.key,
    required this.cues,
    required this.petId,
    required this.mood,
    required this.size,
    this.onTap,
    this.poses,
    this.automaticPose,
    this.allowEffects = true,
  });
  final Stream<List<String>> cues;
  final Stream<String>? poses;
  final PetPose? automaticPose;
  final bool allowEffects;
  final String? petId;
  final PetMood mood;
  final double size;
  final VoidCallback? onTap;

  @override
  State<PetPerformance> createState() => _PetPerformanceState();
}

class _PetPerformanceState extends State<PetPerformance>
    with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  late final _clock = AnimationController(vsync: this);
  late StreamSubscription<List<String>> _listener;
  StreamSubscription<String>? _poses;
  Timer? _lease;
  PetPose? _pose;
  List<String> _queue = const [];
  int _step = 0;
  int _sequence = 0;
  bool _foreground = true;
  bool _motionEnabled = false;
  bool get _active =>
      _foreground &&
      _motionEnabled &&
      widget.allowEffects &&
      widget.mood != PetMood.waiting &&
      widget.mood != PetMood.failed;
  String? get _action => _queue.elementAtOrNull(_step);
  PetMood? _moodOf(String? action) =>
      PetPose.parse(action)?.track ??
      PetMood.values.where((m) => m.name == action).firstOrNull;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final state = WidgetsBinding.instance.lifecycleState;
    _foreground = state == null || state == AppLifecycleState.resumed;
    _poses = widget.poses?.listen(_select);
    _listener = widget.cues.listen(_perform);
    _clock.addStatusListener((status) {
      if (status != AnimationStatus.completed || !mounted) return;
      setState(() => _step++);
      if (_action != null) _play();
    });
  }

  void _select(String mode) {
    if (!mounted || !_active) return;
    final pose = PetPose.parse(mode);
    if (pose == null && mode != 'auto') return;
    _lease?.cancel();
    if (pose != null) {
      _lease = Timer(const Duration(seconds: 60), () => _select('auto'));
    }
    if (pose != _pose) setState(() => _pose = pose);
  }

  void _perform(List<String> actions) {
    if (!mounted ||
        !_active ||
        actions.isEmpty ||
        actions.length > 4 ||
        !actions.every((a) => a == 'spin' || _moodOf(a) != null)) {
      return;
    }
    setState(() {
      _queue = actions;
      _step = 0;
      _sequence++;
    });
    _play();
  }

  void _play() {
    final frames = _moodOf(_action)?.count(3) ?? 8;
    _clock.duration = Duration(milliseconds: 125 * frames);
    _clock.forward(from: 0);
  }

  void _stop() {
    _clock.stop();
    _lease?.cancel();
    _pose = null;
    _queue = const [];
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _motionEnabled =
        TickerMode.valuesOf(context).enabled &&
        !MediaQuery.disableAnimationsOf(context);
    if (!_active) _stop();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    setState(() {
      _foreground = state == AppLifecycleState.resumed;
      if (!_active) _stop();
    });
  }

  @override
  void didUpdateWidget(PetPerformance old) {
    super.didUpdateWidget(old);
    if (old.cues != widget.cues) {
      _listener.cancel();
      _listener = widget.cues.listen(_perform);
      _stop();
    }
    if (old.poses != widget.poses) {
      _poses?.cancel();
      _poses = widget.poses?.listen(_select);
      _stop();
    }
    if (old.petId != widget.petId || !_active) _stop();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _listener.cancel();
    _poses?.cancel();
    _lease?.cancel();
    _clock.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final action = _action;
    final pose = !_active
        ? null
        : action == null
        ? _pose ?? widget.automaticPose
        : PetPose.parse(action);
    final sprite = PetSprite(
      key: action == null ? null : ValueKey((_sequence, _step)),
      petId: widget.petId,
      mood: action == null
          ? pose?.track ?? widget.mood
          : _moodOf(action) ?? PetMood.idle,
      holdPose: action == null && pose != null,
      size: widget.size,
      onTap: widget.onTap,
      performing: action != null,
      animate: action != 'spin',
    );
    if (pose != null) return PetPoseAccent(pose: pose, child: sprite);
    if (action == null ||
        (action != 'spin' &&
            widget.petId != null &&
            !isSavedPortrait(widget.petId))) {
      return sprite;
    }
    // A local turn effect also works for a static portrait or the default cat.
    return AnimatedBuilder(
      animation: _clock,
      child: sprite,
      builder: (context, child) {
        final phase = _clock.value * math.pi * 2;
        if (action == 'spin') {
          return Transform(
            alignment: Alignment.center,
            transform: Matrix4.rotationY(phase),
            child: child,
          );
        }
        final wave = math.sin(phase);
        final dx = switch (action) {
          'running' => 6 * wave,
          'runningLeft' => -6 * wave,
          'failed' => 4 * math.sin(phase * 3),
          _ => 0.0,
        };
        final dy = (action == 'jumping' ? 5 : 1.5) * (math.cos(phase) - 1);
        return Transform.translate(
          offset: Offset(dx, dy),
          child: Transform.rotate(
            angle: action == 'waving' ? .25 * math.sin(phase * 2) : .08 * wave,
            child: child,
          ),
        );
      },
    );
  }
}
