import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../data/timeline.dart';
import 'thought_summary.dart';

String formatTurnElapsed(Duration elapsed) {
  final seconds = elapsed.isNegative ? 0 : elapsed.inSeconds;
  if (seconds < 60) return '$seconds 秒';
  if (seconds < 3600) return '${seconds ~/ 60} 分 ${seconds % 60} 秒';
  return '${seconds ~/ 3600} 小時 ${(seconds % 3600) ~/ 60} 分 ${seconds % 60} 秒';
}

class TurnSpeed extends StatelessWidget {
  const TurnSpeed({super.key, required this.turn, required this.now});
  final TurnSummaryItem? turn;
  final DateTime now;

  @override
  Widget build(BuildContext context) {
    // Nothing to estimate from until the turn has written something.
    final speed = turn?.tokensPerSecondAt(now);
    if (speed == null) return const SizedBox.shrink();
    return Tooltip(
      message: '估算平均輸出速度：含思考文字，耗時包含工具執行與等待。',
      child: Text(
        '≈${speed.toStringAsFixed(1)} TPS',
        style: TextStyle(
          fontSize: 12,
          color: Theme.of(context).colorScheme.outline,
          fontFeatures: const [FontFeature.tabularFigures()],
        ),
      ),
    );
  }
}

class TurnSummaryView extends StatelessWidget {
  const TurnSummaryView({super.key, required this.turn, this.onReusePrompt, this.compact = false, this.showThoughts = false});
  final TurnSummaryItem turn;
  final VoidCallback? onReusePrompt;
  final bool showThoughts;
  final bool compact;

  Future<void> _copy(BuildContext context, String text, String label) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(label), duration: const Duration(seconds: 1)),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final response = turn.responseText;
    final now = turn.endedAt ?? turn.startedAt;
    final actionStyle = IconButton.styleFrom(
      foregroundColor: scheme.outline,
      minimumSize: const Size.square(44),
      fixedSize: const Size.square(44),
      padding: EdgeInsets.zero,
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 10, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          LayoutBuilder(
            builder: (context, constraints) {
              final metrics = Wrap(
                spacing: 12,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  if (turn.tokensPerSecondAt(now) != null)
                    TurnSpeed(turn: turn, now: now),
                  Text(
                    '耗時 ${formatTurnElapsed(turn.elapsedAt(now))}',
                    style: TextStyle(
                      fontSize: 12,
                      color: scheme.outline,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              );
              final actions = Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  IconButton(
                    tooltip: '複製回覆',
                    style: actionStyle,
                    icon: const Icon(Icons.copy_rounded, size: 17),
                    onPressed: response.isEmpty
                        ? null
                        : () => _copy(context, response, '已複製回覆'),
                  ),
                  IconButton(
                    tooltip: '重新使用提示',
                    style: actionStyle,
                    icon: const Icon(Icons.refresh_rounded, size: 19),
                    onPressed: onReusePrompt,
                  ),
                  PopupMenuButton<String>(
                    tooltip: '更多回合操作',
                    style: actionStyle,
                    icon: const Icon(Icons.more_horiz_rounded, size: 19),
                    onSelected: (value) => _copy(
                      context,
                      value == 'thought' ? turn.thoughtText : turn.transcript,
                      value == 'thought' ? '已複製思考內容' : '已複製整個回合',
                    ),
                    itemBuilder: (_) => [
                      if (compact) PopupMenuItem(enabled: false, child: metrics),
                      PopupMenuItem(
                        value: 'turn',
                        enabled: turn.transcript.isNotEmpty,
                        child: const Text('複製整個回合'),
                      ),
                      if (turn.thoughtText.isNotEmpty)
                        const PopupMenuItem(
                          value: 'thought',
                          child: Text('複製思考內容'),
                        ),
                    ],
                  ),
                ],
              );
              if (compact) return Align(alignment: Alignment.centerRight, child: actions);
              if (constraints.maxWidth < 300 ||
                  MediaQuery.textScalerOf(context).scale(12) > 16) {
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [metrics, actions],
                );
              }
              return Row(
                children: [
                  Expanded(child: metrics),
                  const SizedBox(width: 8),
                  actions,
                ],
              );
            },
          ),
          if (showThoughts)
            ThoughtSummary(key: ValueKey('thoughts:${turn.key}'), turn: turn),
        ],
      ),
    );
  }
}
