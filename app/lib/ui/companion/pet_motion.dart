import 'dart:math' as math;
import 'dart:ui';

import '../../data/timeline.dart';

/// Codex v1 = 9 tracks; v2 also has 16 clockwise look poses. Codeaw v3
/// preserves both and adds a separate, user-drawn eight-frame work loop.
const cellWidth = 192;
const cellHeight = 208;
const atlasWidth = 8 * cellWidth;
const atlasRows = {1: 9, 2: 11, 3: 12};
const frameCounts = [6, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8, 8];

int? atlasVersion(int width, int height) {
  if (width != atlasWidth) return null;
  for (final entry in atlasRows.entries) {
    if (height == entry.value * cellHeight) return entry.key;
  }
  return null;
}

Rect atlasCell(int row, int col) => Rect.fromLTWH(
  (col * cellWidth).toDouble(),
  (row * cellHeight).toDouble(),
  cellWidth.toDouble(),
  cellHeight.toDouble(),
);

/// Clockwise from twelve o'clock. Leave a dead zone for a neutral face.
int? lookDirection(Offset fromCenter, double radius) {
  if (fromCenter.distance < radius * .22) return null;
  return (math.atan2(fromCenter.dx, -fromCenter.dy) * 8 / math.pi).round() % 16;
}

enum PetMood {
  idle('待機', 0),
  thinking('思考', 8),
  working('工作', 7),
  running('向右跑', 1),
  runningLeft('向左跑', 2),
  waving('揮手', 3, once: true),
  jumping('完成', 4, once: true),
  failed('失敗', 5),
  waiting('等候', 6),
  responding('回覆', 7),
  review('檢查', 8),
  look('環視', 9);

  const PetMood(this.label, this.row, {this.once = false});

  final String label;
  final int row;
  final bool once;

  int _row(int version) {
    if (this == working && version == 3) return 11;
    if (this == look && version == 1) return 0;
    return row;
  }

  int count(int version) => switch (this) {
    look when version >= 2 => 16,
    thinking => 4,
    _ => frameCounts[_row(version)],
  };

  Rect source(int index, int version) {
    final frame = index % count(version);
    if (this == thinking) return atlasCell(8, const [0, 1, 2, 1][frame]);
    return atlasCell(_row(version) + frame ~/ 8, frame % 8);
  }

  /// Keep the original per-cell durations, including longer holds at rest.
  Duration duration(int index, int version, int frameMs) {
    final last = index == count(version) - 1;
    final ms = this == thinking
        ? 330
        : switch (_row(version)) {
            0 => const [1680, 660, 660, 840, 840, 1920][index],
            1 || 2 || 7 => last ? 220 : 120,
            3 || 4 => last ? 280 : 140,
            5 => last ? 240 : 140,
            6 => last ? 260 : 150,
            8 => last ? 280 : 150,
            11 => frameMs.clamp(80, 300),
            _ => 140,
          };
    return Duration(milliseconds: ms);
  }
}

/// Driven by the same reduced ACP activity as the chat's working indicator.
PetMood activityMood(Timeline timeline, {bool pending = false, bool failed = false}) {
  if (failed || timeline.state == 'failed') return PetMood.failed;
  if (pending || timeline.state == 'requires_action') return PetMood.waiting;
  if (!timeline.running) return PetMood.idle;
  return switch (timeline.activity) {
    TurnActivity.thinking => PetMood.thinking,
    TurnActivity.responding => PetMood.responding,
    TurnActivity.tool => switch (timeline.activeTool?.kind) {
      'read' || 'search' || 'fetch' => PetMood.review,
      'think' => PetMood.thinking,
      'execute' => PetMood.running,
      _ => PetMood.working,
    },
  };
}

/// Never celebrate a cancellation, a failed turn, or a history page loading.
PetMood settledMood(Timeline timeline, TurnSummaryItem? previous) {
  if (previous == null || previous.endedAt == null) return PetMood.idle;
  for (final item in timeline.items.reversed) {
    if (item == previous.prompt || item is TurnSummaryItem && item != previous) break;
    if (item is ErrorItem) return PetMood.failed;
    if (item is StopItem) return item.stopReason == 'cancelled' ? PetMood.idle : PetMood.failed;
  }
  return PetMood.jumping;
}
