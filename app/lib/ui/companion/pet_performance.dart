import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'pet_sprite.dart';

/// Short, local expressions requested by the companion. A new cue supersedes
/// the last one. On completion, return to the latest real chat activity.
class PetPerformance extends StatefulWidget {
  const PetPerformance({
    super.key,
    required this.cues,
    required this.petId,
    required this.mood,
    required this.size,
    this.onTap,
  });
  final Stream<List<String>> cues;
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
  List<String> _queue = const [];
  int _step = 0;
  int _sequence = 0;
  bool _active = false;
  String? get _action => _queue.elementAtOrNull(_step);
  PetMood? get _mood =>
      PetMood.values.where((m) => m.name == _action).firstOrNull;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _listener = widget.cues.listen(_perform);
    _clock.addStatusListener((status) {
      if (status != AnimationStatus.completed || !mounted) return;
      setState(() => _step++);
      if (_action != null) _play();
    });
  }

  void _perform(List<String> actions) {
    if (!mounted ||
        !_active ||
        actions.isEmpty ||
        actions.length > 4 ||
        !actions.every(
          (a) => a == 'spin' || PetMood.values.any((m) => m.name == a),
        )) {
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
    final frames = _mood?.count(3) ?? 8;
    _clock.duration = Duration(milliseconds: 125 * frames);
    _clock.forward(from: 0);
  }

  void _stop() {
    _clock.stop();
    _queue = const [];
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _active =
        TickerMode.valuesOf(context).enabled &&
        !MediaQuery.disableAnimationsOf(context);
    if (!_active) _stop();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) {
      _active = false;
      if (_action != null) setState(_stop);
    } else {
      _active =
          TickerMode.valuesOf(context).enabled &&
          !MediaQuery.disableAnimationsOf(context);
    }
  }

  @override
  void didUpdateWidget(PetPerformance old) {
    super.didUpdateWidget(old);
    if (old.cues != widget.cues) {
      _listener.cancel();
      _listener = widget.cues.listen(_perform);
      _stop();
    }
    if (old.petId != widget.petId) _stop();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _listener.cancel();
    _clock.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final action = _action;
    final sprite = PetSprite(
      key: action == null ? null : ValueKey((_sequence, _step)),
      petId: widget.petId,
      mood: action == null ? widget.mood : _mood ?? PetMood.idle,
      size: widget.size,
      onTap: widget.onTap,
      performing: action != null,
      animate: action != 'spin',
    );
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
