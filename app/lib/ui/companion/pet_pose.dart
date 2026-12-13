import 'dart:async';

import 'package:flutter/material.dart';

import '../../data/timeline.dart';
import '../common/code_view.dart' show languageForPath;
import 'pet_motion.dart';

/// Presentation only. None of these is a permission, a result or an atlas row.
/// Versions 1/2 already fall back to the response track for working; v3 can
/// use the user's work loop. The accent works even without a sprite sheet.
enum PetPose {
  thinking('思考中', PetMood.thinking, Icons.more_horiz_rounded),
  working('工作中', PetMood.working, Icons.handyman_rounded),
  coding('打程式中', PetMood.working, Icons.code_rounded),
  reading('閱讀中', PetMood.review, Icons.menu_book_rounded),
  searching('搜尋中', PetMood.look, Icons.search_rounded),
  writing('撰寫中', PetMood.responding, Icons.edit_rounded),
  testing('測試中', PetMood.review, Icons.science_outlined),
  review('檢查中', PetMood.review, Icons.fact_check_outlined),
  responding('回覆中', PetMood.responding, Icons.chat_bubble_outline_rounded);

  const PetPose(this.label, this.track, this.icon);
  final String label;
  final PetMood track;
  final IconData icon;

  static PetPose? parse(String? value) => values.where((p) => p.name == value).firstOrNull;

  // Refine an actual active tool without changing ACP activity or its label.
  // Keep inference and other tools on their normal tracks by default.
  static PetPose? forActivity(Timeline timeline) {
    if (timeline.state != 'running') return null;
    final tool = timeline.activeTool;
    switch (tool?.kind) {
      case 'read' || 'fetch':
        return reading;
      case 'search':
        return searching;
      case 'edit':
        final input = tool?.rawInput;
        final path = tool?.locations?.firstOrNull?['path'] ?? (input is Map ? input['path'] : null);
        if (path is! String) return null;
        return switch (languageForPath(path)) {
          null || 'markdown' => writing,
          _ => coding,
        };
      default:
        return null;
    }
  }
}

/// A small, local four-beat motif; do not run a display-rate ticker for this.
/// The parent removes it on background, reduced motion or turn completion.
class PetPoseAccent extends StatefulWidget {
  const PetPoseAccent({super.key, required this.pose, required this.child});
  final PetPose pose;
  final Widget child;

  @override
  State<PetPoseAccent> createState() => _PetPoseAccentState();
}

class _PetPoseAccentState extends State<PetPoseAccent> with WidgetsBindingObserver {
  Timer? _timer;
  int _beat = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _start();
  }

  void _start() {
    _timer = Timer.periodic(const Duration(milliseconds: 240), (_) {
      setState(() => _beat = (_beat + 1) % 4);
    });
  }

  // Pausing may suspend frames before the parent can unmount this accent.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _timer?.cancel();
    if (state == AppLifecycleState.resumed) _start();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final pose = widget.pose;
    final swing = const [0.0, 1.0, 0.0, -1.0][_beat];
    final offset = switch (pose) {
      PetPose.coding => Offset(swing, _beat.isOdd ? 1.4 : 0),
      PetPose.searching || PetPose.reading => Offset(1.6 * swing, 0),
      PetPose.writing => Offset(swing, -swing),
      _ => Offset(0, swing),
    };
    return Stack(
      children: [
        Transform.translate(offset: offset, child: widget.child),
        PositionedDirectional(
          end: 0,
          bottom: 0,
          child: IgnorePointer(
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: scheme.primaryContainer,
                borderRadius: BorderRadius.circular(7),
                border: Border.all(color: scheme.surface),
              ),
              child: Padding(
                padding: const EdgeInsets.all(2),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      pose.icon,
                      size: 15,
                      color: scheme.onPrimaryContainer,
                      semanticLabel: '動作：${pose.label}',
                    ),
                    if (pose == PetPose.coding)
                      SizedBox(
                        width: 2,
                        height: 10,
                        child: ColoredBox(color: _beat < 2 ? scheme.onPrimaryContainer : Colors.transparent),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
