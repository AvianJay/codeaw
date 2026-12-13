import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/companion/animation_draft.dart';
import 'package:codeaw/ui/companion/pet_motion.dart';
import 'package:codeaw/ui/companion/pet_sprite.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

/// Synthetic fixtures only: distinct colors identify row/column and preserve alpha.
Future<Uint8List> _fixture({int? version, bool emptyLast = false, bool oddGrid = false}) async {
  final recorder = ui.PictureRecorder();
  final canvas = ui.Canvas(recorder);
  final rows = version == null ? 2 : atlasRows[version]!;
  for (var row = 0; row < rows; row++) {
    final count = version == null ? 4 : frameCounts[row];
    for (var col = 0; col < count; col++) {
      if (emptyLast && col == count - 1 && row == rows - 1) continue;
      final cell = version == null ? Rect.fromLTWH(col * 48.0, row * 52.0, 48, 52) : atlasCell(row, col);
      canvas.drawRect(cell.deflate(5), Paint()..color = Color.fromARGB(255, 10 + row, 30 + col, 100));
    }
  }
  final picture = recorder.endRecording();
  final image = await picture.toImage(
    version == null ? (oddGrid ? 193 : 192) : atlasWidth,
    version == null ? (oddGrid ? 105 : 104) : rows * cellHeight,
  );
  try {
    return Uint8List.sublistView((await image.toByteData(format: ui.ImageByteFormat.png))!);
  } finally {
    image.dispose();
    picture.dispose();
  }
}

Rect? _source(WidgetTester tester) => tester
    .widgetList<CustomPaint>(find.byType(CustomPaint))
    .map((p) => p.painter)
    .whereType<PetPainter>()
    .single
    .source;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Uint8List v2, grid, v3;
  setUpAll(() async {
    v2 = await _fixture(version: 2);
    v3 = await _fixture(version: 3);
    grid = await _fixture();
  });

  test('atlas boundaries and gaze never address blank or nonexistent cells', () {
    expect(atlasVersion(1536, 1872), 1);
    expect(atlasVersion(1536, 2288), 2);
    expect(atlasVersion(1536, 2496), 3);
    expect(atlasVersion(1536, 2080), isNull);
    expect(atlasVersion(512, 512), isNull);
    expect(lookDirection(Offset.zero, 50), isNull);
    expect(lookDirection(const Offset(0, -50), 50), 0);
    expect(lookDirection(const Offset(50, 0), 50), 4);
    expect(lookDirection(const Offset(0, 50), 50), 8);
    expect(lookDirection(const Offset(-50, 0), 50), 12);
    for (final version in atlasRows.keys) {
      for (final mood in PetMood.values) {
        for (var i = 0; i < mood.count(version); i++) {
          final src = mood.source(i, version);
          final row = src.top ~/ cellHeight;
          expect(row, lessThan(atlasRows[version]!));
          expect(src.left ~/ cellWidth, lessThan(frameCounts[row]));
          expect(mood.duration(i, version, 125).inMilliseconds, isPositive);
        }
      }
    }
    expect(PetMood.working.source(7, 3), atlasCell(11, 7));
    expect(PetMood.working.source(5, 2), atlasCell(7, 5));
    expect(PetMood.look.source(15, 2), atlasCell(10, 7));
  });

  test('real ACP state, permission, tool activity, end and failure drive different moods', () {
    final timeline = Timeline();
    expect(activityMood(timeline), PetMood.idle);
    timeline.setTurnState('running');
    expect(activityMood(timeline), PetMood.thinking);
    final turn = timeline.currentTurn;
    for (final (kind, expected) in [
      ('edit', PetMood.working),
      ('read', PetMood.review),
      ('execute', PetMood.running),
    ]) {
      timeline.apply('session/update', {
        'update': {'sessionUpdate': 'tool_call', 'toolCallId': 'x', 'kind': kind, 'status': 'in_progress'},
      });
      expect(activityMood(timeline), expected);
    }
    expect(activityMood(timeline, pending: true), PetMood.waiting);
    expect(activityMood(timeline, failed: true), PetMood.failed);
    timeline.apply('session/update', {
      'update': {'sessionUpdate': 'tool_call_update', 'toolCallId': 'x', 'status': 'completed'},
    });
    timeline.apply('session/update', {
      'update': {
        'sessionUpdate': 'agent_message_chunk',
        'content': {'type': 'text', 'text': 'done'},
      },
    });
    expect(activityMood(timeline), PetMood.responding);
    timeline.apply('_codeaw/event', {
      'event': {'type': 'state', 'state': 'idle', 'stopReason': 'end_turn'},
    });
    expect(settledMood(timeline, turn), PetMood.jumping);
    expect(settledMood(timeline, null), PetMood.idle);
    for (final stop in ['cancelled', 'error']) {
      final next = Timeline()..setTurnState('running');
      final prior = next.currentTurn;
      if (stop == 'error') {
        next.apply('_codeaw/event', {
          'event': {'type': 'error', 'message': 'error'},
        });
      }
      next.apply('_codeaw/event', {
        'event': {'type': 'state', 'state': 'idle', 'stopReason': stop},
      });
      expect(settledMood(next, prior), stop == 'error' ? PetMood.failed : PetMood.idle);
    }
  });

  test('import preserves v1 and v2; appending a grid preserves every v2 row including all 16 look poses', () async {
    final one = await AnimationDraft.decode(await _fixture(version: 1));
    expect(one.version, 1);
    final original = await AnimationDraft.decode(v2);
    expect(original.version, 2);
    final draft = await AnimationDraft.decode(grid, grid: true, preserve: MemoryImage(original.preview));
    final data = draft.withFrameMs(225).toJson();
    expect(data.keys.toSet(), {'width', 'height', 'version', 'frameMs', 'rgba', 'approved'});
    expect(data['approved'], isTrue);
    expect(data['frameMs'], 225);
    expect(data['version'], 3);
    expect(data['height'], 2496);
    final pixels = base64Decode(data['rgba']);
    expect(pixels.length, 1536 * 2496 * 4);
    for (var row = 0; row < 12; row++) {
      for (var col = 0; col < frameCounts[row]; col++) {
        final offset = (((row * cellHeight + 104) * atlasWidth) + col * cellWidth + 96) * 4;
        expect(pixels.sublist(offset, offset + 4), [
          10 + (row == 11 ? col ~/ 4 : row),
          30 + (row == 11 ? col % 4 : col),
          100,
          255,
        ]);
      }
    }
  });

  test('a generated odd-sized grid only replaces the chosen row, including on v3', () async {
    final odd = await _fixture(oddGrid: true);
    for (final target in [PetMood.idle, PetMood.waving, PetMood.jumping, PetMood.running, PetMood.working]) {
      final draft = await AnimationDraft.decode(
        odd,
        grid: true,
        preserve: MemoryImage(v3),
        target: target,
        frameMs: 175,
        playOnIdle: true,
      );
      expect(draft.version, 3);
      expect(draft.frameMs, 175);
      expect(draft.playOnIdle, target != PetMood.idle);
      final pixels = base64Decode(draft.toJson()['rgba']);
      final targetRow = target == PetMood.working ? 11 : target.row;
      for (var row = 0; row < 12; row++) {
        for (var col = 0; col < frameCounts[row]; col++) {
          final offset = (((row * cellHeight + 104) * atlasWidth) + col * cellWidth + 96) * 4;
          final sampled = (col * 8 / frameCounts[row]).round();
          expect(pixels.sublist(offset, offset + 4), [
            10 + (row == targetRow ? sampled ~/ 4 : row),
            30 + (row == targetRow ? sampled % 4 : col),
            100,
            255,
          ]);
        }
      }
      // Transparent margins must not expose an old, larger drawing underneath.
      expect(pixels[((targetRow * cellHeight + 8) * atlasWidth + 8) * 4 + 3], 0);
    }
  });

  test('non-work edits keep legacy versions, validate all eight beats and never write gaze rows', () async {
    for (final v in [1, 2]) {
      final edited = await AnimationDraft.decode(
        grid,
        grid: true,
        preserve: MemoryImage(await _fixture(version: v)),
        target: PetMood.waving,
      );
      expect(edited.version, v);
      expect(edited.toJson().keys, isNot(contains('frameMs')));
    }
    // Waving samples 0, 2, 4, 6, but a missing beat 7 is still invalid.
    await expectLater(
      AnimationDraft.decode(await _fixture(emptyLast: true), grid: true, target: PetMood.waving),
      throwsFormatException,
    );
    await expectLater(AnimationDraft.decode(grid, grid: true, target: PetMood.look), throwsFormatException);
    await expectLater(
      AnimationDraft.decode(grid, grid: true, preserve: MemoryImage(grid)),
      throwsA(isA<AnimationBaseException>()),
    );
    await expectLater(
      AnimationDraft.decode(grid, grid: true, preserve: MemoryImage(await _fixture(version: 2, emptyLast: true))),
      throwsA(isA<AnimationBaseException>()),
    );
  });

  test('malformed, incomplete and animated input never become saved animations', () async {
    await expectLater(AnimationDraft.decode(grid), throwsFormatException);
    await expectLater(AnimationDraft.decode(Uint8List(5), grid: true), throwsFormatException);
    final apng = Uint8List.fromList(grid)..setRange(12, 16, ascii.encode('acTL'));
    await expectLater(AnimationDraft.decode(apng, grid: true), throwsFormatException);
    await expectLater(AnimationDraft.decode(await _fixture(emptyLast: true), grid: true), throwsFormatException);
    await expectLater(AnimationDraft.decode(await _fixture(version: 2, emptyLast: true)), throwsFormatException);
  });

  testWidgets('frame actually repaints; inactive tabs, reduced motion and static avatars do not advance', (
    tester,
  ) async {
    Future<void> show({
      bool enabled = true,
      bool reduce = false,
      bool animate = true,
      bool idleLoop = false,
      bool hold = false,
      PetMood mood = PetMood.working,
    }) => tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(disableAnimations: reduce),
          child: TickerMode(
            enabled: enabled,
            child: Center(
              child: PetSprite(preview: v3, mood: mood, animate: animate, holdPose: hold, frameMs: 100, playOnIdle: idleLoop),
            ),
          ),
        ),
      ),
    );
    await show();
    await tester.runAsync(() => precacheImage(MemoryImage(v3), tester.element(find.byType(PetSprite))));
    await tester.pump();
    expect(_source(tester), atlasCell(11, 0));
    await tester.pump(const Duration(milliseconds: 100));
    expect(_source(tester), atlasCell(11, 1));
    await show(enabled: false);
    await tester.pump(const Duration(seconds: 1));
    expect(_source(tester), atlasCell(11, 1));
    await show(reduce: true);
    await tester.pump(const Duration(seconds: 1));
    expect(_source(tester), atlasCell(11, 1));
    await show(animate: false);
    await tester.pump(const Duration(seconds: 1));
    expect(_source(tester), atlasCell(0, 0));
    await show(mood: PetMood.waving);
    expect(_source(tester), atlasCell(3, 0));
    await tester.pump(const Duration(milliseconds: 700));
    expect(_source(tester), atlasCell(0, 0));
    await show(mood: PetMood.idle, idleLoop: true);
    await tester.pump(const Duration(milliseconds: 700));
    expect(_source(tester), atlasCell(11, 7));
    await show(mood: PetMood.idle);
    expect(_source(tester), atlasCell(0, 0));
    await show(mood: PetMood.thinking, hold: true);
    await tester.pump(const Duration(milliseconds: 1320));
    expect(_source(tester), atlasCell(8, 0));
    await show(mood: PetMood.thinking);
    await tester.pump(const Duration(milliseconds: 1320));
    expect(_source(tester), atlasCell(11, 0));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('finger gaze follows clockwise v2 poses and releases back to idle', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Center(child: PetSprite(preview: v2, size: 100)),
      ),
    );
    await tester.runAsync(() => precacheImage(MemoryImage(v2), tester.element(find.byType(PetSprite))));
    await tester.pump();
    final center = tester.getCenter(find.byType(PetSprite));
    final touch = await tester.startGesture(center + const Offset(0, -40));
    await tester.pump();
    expect(_source(tester), atlasCell(9, 0));
    await touch.moveTo(center + const Offset(-40, 0));
    await tester.pump();
    expect(_source(tester), atlasCell(10, 4));
    await touch.up();
    await tester.pump();
    expect(_source(tester), atlasCell(0, 0));
    await tester.pumpWidget(const SizedBox());
  });
}
