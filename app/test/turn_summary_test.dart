import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/chat/composer.dart';
import 'package:codeaw/ui/chat/turn_summary.dart';
import 'package:codeaw/ui/chat/working_indicator.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

final _start = DateTime.utc(2026, 10, 3, 12);

void _event(Timeline t, Map<String, dynamic> event, int seconds) {
  t.apply('_codeaw/event', {
    'event': event,
    '_meta': {
      'codeaw': {
        't': _start.add(Duration(seconds: seconds)).millisecondsSinceEpoch,
      },
    },
  });
  t.flush();
}

void _message(
  Timeline t,
  String mid,
  String text, {
  MessageRole role = MessageRole.agent,
  String? promptId,
  bool queued = false,
  int? atMs,
  String? parent,
  int? seq,
}) {
  t.apply('session/update', {
    '_meta': {
      'codeaw': {
        if (atMs != null) 't': _start.millisecondsSinceEpoch + atMs,
        'seq': ?seq,
      },
    },
    'update': {
      'sessionUpdate': switch (role) {
        MessageRole.user => 'user_message_chunk',
        MessageRole.agent => 'agent_message_chunk',
        MessageRole.thought => 'agent_thought_chunk',
      },
      'content': {'type': 'text', 'text': text},
      '_meta': {
        'parentToolCallId': ?parent,
        'codeaw': {
          'mid': mid,
          'promptId': ?promptId,
          if (queued) 'queued': true,
        },
      },
    },
  });
  t.flush();
}

void _begin(Timeline t, String promptId, int seconds) => _event(t, {
  'type': 'state',
  'state': 'running',
  'turnPromptId': promptId,
  'turnStartedAt': _start
      .add(Duration(seconds: seconds))
      .millisecondsSinceEpoch,
}, seconds);

void _end(
  Timeline t,
  String promptId,
  int start,
  int end, {
  String reason = 'end_turn',
}) => _event(t, {
  'type': 'state',
  'state': 'idle',
  'stopReason': reason,
  'completedTurn': {
    'promptId': promptId,
    'startedAt': _start.add(Duration(seconds: start)).millisecondsSinceEpoch,
    'endedAt': _start.add(Duration(seconds: end)).millisecondsSinceEpoch,
  },
}, end);

Widget _wrap(Widget child, {double scale = 1}) => MaterialApp(
  home: Scaffold(
    body: MediaQuery(
      data: MediaQueryData(textScaler: TextScaler.linear(scale)),
      child: child,
    ),
  ),
);

void main() {
  test(
    'keeps each queued turn separate, includes thoughts, freezes duration, and deduplicates completion',
    () {
      final t = Timeline();
      _message(t, 'u-p1', '第一個提示', role: MessageRole.user, promptId: 'p1');
      _begin(t, 'p1', 0);
      _message(t, 'm1', 'abcd', atMs: 250);
      _message(t, 'm1', 'efgh', atMs: 500);
      _message(t, 'think1', '思考', role: MessageRole.thought, atMs: 750);
      _message(
        t,
        'u-p2',
        '排隊提示',
        role: MessageRole.user,
        promptId: 'p2',
        queued: true,
      );
      _event(t, {
        'type': 'state',
        'state': 'requires_action',
        'turnStartedAt': _start.millisecondsSinceEpoch,
      }, 1);
      _event(t, {
        'type': 'state',
        'state': 'running',
        'turnStartedAt': _start.millisecondsSinceEpoch,
      }, 3);
      _message(t, 'm2', '完成', atMs: 3250);
      expect(t.currentTurn!.estimatedTokens, 6);
      _end(t, 'p1', 0, 4);
      final first = t.items.whereType<TurnSummaryItem>().single;
      expect(first.responseText, 'abcdefgh\n\n完成');
      expect(first.thoughtText, '思考');
      expect(first.prompt!.text, '第一個提示');
      expect(
        first.elapsedAt(_start.add(const Duration(days: 1))),
        const Duration(seconds: 4),
      );
      expect(first.tokensPerSecondAt(_start), 6);
      _end(t, 'p1', 0, 4);
      expect(t.items.whereType<TurnSummaryItem>(), hasLength(1));

      _event(t, {'type': 'dequeued', 'promptId': 'p2'}, 4);
      _begin(t, 'p2', 4);
      expect(t.currentTurn!.estimatedTokens, 0);
      _message(t, 'm3', '第二回覆', atMs: 5000);
      _end(t, 'p2', 4, 6, reason: 'cancelled');
      final second = t.items.whereType<TurnSummaryItem>().last;
      expect(second.prompt!.text, '排隊提示');
      expect(second.responseText, '第二回覆');
      expect(second.estimatedTokens, 4);
      expect(second.tokensPerSecondAt(_start), isNull);
      expect(t.items.last, same(second));
      t.clear();
      expect(t.currentTurn, isNull);
      expect(t.items, isEmpty);
      t.dispose();
    },
  );

  test('samples only streamed text, not tools, approvals, stalls or tail time', () {
    final t = Timeline();
    _begin(t, 'p', 0);
    final turn = t.currentTurn!;
    final later = _start.add(const Duration(days: 1));
    _message(t, 'thought', '先想想', role: MessageRole.thought, atMs: 20000);
    expect(turn.tokensPerSecondAt(later), isNull);
    _message(t, 'thought', '分析', role: MessageRole.thought, atMs: 20500);
    expect(turn.tokensPerSecondAt(later), 4);
    // Even a short tool call must end the burst.
    for (final status in ['in_progress', 'completed']) {
      t.apply('session/update', {
        '_meta': {'codeaw': {'t': _start.millisecondsSinceEpoch + 20700}},
        'update': {
          'sessionUpdate': status == 'in_progress' ? 'tool_call' : 'tool_call_update',
          'toolCallId': 'tool',
          'status': status,
        },
      });
    }
    _message(t, 'answer', 'a buffered first chunk', atMs: 20900);
    expect(turn.tokensPerSecondAt(later), 4);
    _message(t, 'child', '不列入速度', parent: 'tool', atMs: 21000);
    _message(t, 'answer', 'abcd', atMs: 21400);
    expect(turn.tokensPerSecondAt(later), 3);
    _event(t, {
      'type': 'state',
      'state': 'requires_action',
      'turnStartedAt': _start.millisecondsSinceEpoch,
    }, 22);
    _event(t, {
      'type': 'state',
      'state': 'running',
      'turnStartedAt': _start.millisecondsSinceEpoch,
    }, 23);
    _message(t, 'answer', '恢復', atMs: 23100);
    _message(t, 'answer', '', atMs: 45000);
    _message(t, 'answer', '又恢復', atMs: 45200);
    expect(turn.tokensPerSecondAt(later), 3);
    _message(t, 'answer', '這是測試', atMs: 46200);
    _end(t, 'p', 0, 180);
    // 7 measured tokens in 2 seconds, not all visible text over 3 minutes.
    expect(turn.tokensPerSecondAt(later), 3.5);
    expect(turn.elapsedAt(later), const Duration(minutes: 3));
    expect(turn.responseText, isNot(contains('不列入速度')));
    t.dispose();
  });

  test('does not manufacture speed for missing, batched or reversed timestamps', () {
    final t = Timeline();
    _begin(t, 'p', 0);
    final turn = t.currentTurn!;
    _message(t, 'm', 'whole response');
    _message(t, 'm', 'prefix', atMs: 1000);
    _message(t, 'm', '同時', atMs: 1000);
    _message(t, 'm', '晚到', atMs: 900);
    expect(turn.tokensPerSecondAt(_start), isNull);
    _message(t, 'm', 'ab', atMs: 1500);
    _message(t, 'm', 'cd', atMs: 1500);
    expect(turn.tokensPerSecondAt(_start), 2);
    t.dispose();
  });

  test('waits for a useful interval and keeps fractional tokens across chunks', () {
    final t = Timeline();
    _begin(t, 'p', 0);
    final turn = t.currentTurn!;
    _message(t, 'm', 'first', atMs: 500);
    _message(t, 'm', 'ab', atMs: 501);
    expect(turn.tokensPerSecondAt(_start), isNull);
    _message(t, 'm', 'c', atMs: 600);
    expect(turn.tokensPerSecondAt(_start), 7.5);
    _message(t, 'm', 'a new batch', atMs: 2601);
    expect(turn.tokensPerSecondAt(_start), 7.5);
    _message(t, 'm', '😀', atMs: 2701);
    expect(turn.tokensPerSecondAt(_start), 8.75);
    t.dispose();
  });

  test('hydrating an earlier tool and repeating its status leave the stream intact', () {
    final t = Timeline();
    _begin(t, 'p', 0);
    void tool(int seq, String type) => t.apply('session/update', {
      '_meta': {'codeaw': {'seq': seq, 't': _start.millisecondsSinceEpoch + seq * 100}},
      'update': {'sessionUpdate': type, 'toolCallId': 'read', 'status': 'completed'},
    });
    tool(2, 'tool_call');
    _message(t, 'm', '開頭', atMs: 300, seq: 3);
    tool(2, 'tool_call');
    tool(4, 'tool_call_update');
    _message(t, 'm', '文字', atMs: 800, seq: 5);
    expect(t.currentTurn!.tokensPerSecondAt(_start), 4);
    t.dispose();
  });

  test('preserves the active sample across cache restore and delta replay', () {
    final t = Timeline();
    _begin(t, 'p', 0);
    _message(t, 'm', '開頭', atMs: 8000);
    _message(t, 'm', '一二三', atMs: 8500);
    final resumed = Timeline.fromSnapshot(t.toSnapshot());
    expect(resumed.currentTurn!.tokensPerSecondAt(_start), 6);
    _message(resumed, 'm', 'abcd', atMs: 9000);
    _end(resumed, 'p', 0, 50);
    final cached = Timeline.fromSnapshot(resumed.toSnapshot());
    final turn = cached.items.whereType<TurnSummaryItem>().single;
    expect(turn.tokensPerSecondAt(_start), 4);
    expect(turn.elapsedAt(_start), const Duration(seconds: 50));
    final legacy = cached.toSnapshot();
    (legacy['turns'] as List).single.remove('generation');
    final old = Timeline.fromSnapshot(legacy);
    expect(old.items.whereType<TurnSummaryItem>().single.tokensPerSecondAt(_start), isNull);
    old.dispose();
    cached.dispose();
    resumed.dispose();
    t.dispose();
  });

  test('active compact replay resumes at the last original chunk without double counting', () {
    final t = Timeline();
    final start = _start.millisecondsSinceEpoch;
    _event(t, {
      'type': 'state',
      'state': 'running',
      'turnStartedAt': start,
      'turnPromptId': 'p',
      'generation': {
        'throughSeq': 8,
        'durationMs': 500,
        'tokenQuarters': 4,
        'lastTextAt': start + 1500,
        'timedBatch': true,
      },
    }, 0);
    t.apply('session/update', {
      '_meta': {'codeaw': {'seq': 8, 't': start + 10}},
      'update': {'sessionUpdate': 'tool_call', 'toolCallId': 'tool', 'status': 'completed'},
    });
    _message(t, 'answer', 'prefix同時晚到abcd', atMs: 1000, seq: 7);
    expect(t.currentTurn!.tokensPerSecondAt(_start), 2);
    _message(t, 'answer', '繼續', atMs: 2000, seq: 9);
    expect(t.currentTurn!.tokensPerSecondAt(_start), 3);
    final older = Timeline();
    _begin(older, 'p', 0);
    _message(older, 'early', '早', atMs: 100, seq: 2);
    _message(older, 'early', '期', atMs: 200, seq: 3);
    t.prependHistory(older);
    expect(t.currentTurn!.tokensPerSecondAt(_start), 3);
    _end(t, 'p', 0, 60);
    expect(t.items.whereType<TurnSummaryItem>().single.tokensPerSecondAt(_start), 3);
    older.dispose();
    t.dispose();
  });

  test('a completed checkpoint survives folded text and a missing start page', () {
    for (final includeStart in [true, false]) {
      final t = Timeline();
      if (includeStart) _begin(t, 'p', 0);
      _message(t, 'answer', '合併的完整回覆', atMs: 20900, seq: 14);
      _event(t, {
        'type': 'state',
        'state': 'idle',
        'completedTurn': {
          'promptId': 'p',
          'startedAt': _start.millisecondsSinceEpoch,
          'endedAt': _start.millisecondsSinceEpoch + 180000,
        },
        'generation': {'throughSeq': 15, 'durationMs': 2000, 'tokenQuarters': 28},
      }, 180);
      final turn = t.items.whereType<TurnSummaryItem>().single;
      expect(turn.tokensPerSecondAt(_start), 3.5);
      expect(turn.elapsedAt(_start), const Duration(minutes: 3));
      t.dispose();
    }
  });

  testWidgets(
    'shows live estimated TPS and preserves the final footer after idle',
    (tester) async {
      final t = Timeline();
      _begin(t, 'p1', 0);
      var now = _start;
      await tester.pumpWidget(
        _wrap(WorkingIndicator(timeline: t, now: () => now)),
      );
      // Nothing written yet, so there is no speed to show.
      expect(find.textContaining('TPS'), findsNothing);
      _message(t, 'm1', 'abcd', atMs: 10000);
      now = _start.add(const Duration(seconds: 10));
      await tester.pump(const Duration(seconds: 1));
      expect(find.textContaining('TPS'), findsNothing);
      _message(t, 'm1', 'efgh', atMs: 11000);
      now = _start.add(const Duration(seconds: 11));
      await tester.pump(); // The first sample need not wait for the timer.
      expect(find.text('≈1.0 TPS'), findsOneWidget);
      now = _start.add(const Duration(seconds: 42));
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('≈1.0 TPS'), findsOneWidget);
      expect(find.text('42 秒'), findsOneWidget);
      _end(t, 'p1', 0, 42);
      await tester.pump();
      expect(find.textContaining('TPS'), findsNothing);
      await tester.pumpWidget(
        _wrap(
          TurnSummaryView(turn: t.items.whereType<TurnSummaryItem>().single),
        ),
      );
      expect(find.text('≈1.0 TPS'), findsOneWidget);
      expect(find.text('耗時 42 秒'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      t.dispose();
    },
  );

  testWidgets(
    'copies the complete response and transcript, and reuses the prompt in the composer',
    (tester) async {
      final client = BridgeClient(
        HostConfig(
          name: 'test',
          urls: ['ws://localhost/acp'],
          token: 'test',
          deviceId: 'test',
          deviceName: 'test',
        ),
      );
      final c = SessionController(client, 'fake:test');
      final t = c.timeline;
      _message(t, 'u-p1', '原提示', role: MessageRole.user, promptId: 'p1');
      _begin(t, 'p1', 0);
      _message(t, 'thought', '思考內容', role: MessageRole.thought);
      _message(t, 'm1', '前段');
      _message(t, 'm2', '後段');
      _end(t, 'p1', 0, 5);
      final turn = t.items.whereType<TurnSummaryItem>().single;
      String? copied;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied = (call.arguments as Map)['text'] as String;
          }
          return null;
        },
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        ),
      );
      c.draft = '既有草稿';
      await tester.pumpWidget(
        _wrap(
          ListenableBuilder(
            listenable: c,
            builder: (_, _) => Column(
              children: [
                TurnSummaryView(
                  turn: turn,
                  onReusePrompt: () => c.reusePrompt(turn.prompt!),
                ),
                Composer(controller: c),
              ],
            ),
          ),
        ),
      );
      await tester.tap(find.byTooltip('複製回覆'));
      await tester.pump();
      expect(copied, '前段\n\n後段');
      await tester.tap(find.byTooltip('更多回合操作'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('複製整個回合'));
      await tester.pumpAndSettle();
      expect(copied, '你：\n原提示\n\nAgent：\n前段\n\n後段');
      await tester.tap(find.byTooltip('重新使用提示'));
      await tester.pump();
      expect(c.draft, '既有草稿\n\n原提示');
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        c.draft,
      );
      await tester.pumpWidget(const SizedBox());
      c.dispose();
      client.dispose();
    },
  );

  testWidgets(
    'fits on a narrow phone with large text and no generated response',
    (tester) async {
      tester.view.physicalSize = const Size(320, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final t = Timeline();
      _begin(t, 'p1', 0);
      _end(t, 'p1', 0, 7384, reason: 'error');
      await tester.pumpWidget(
        _wrap(
          TurnSummaryView(turn: t.items.whereType<TurnSummaryItem>().single),
          scale: 1.8,
        ),
      );
      expect(find.text('耗時 2 小時 3 分 4 秒'), findsOneWidget);
      expect(find.textContaining('TPS'), findsNothing);
      expect(
      tester.widget<IconButton>(find.widgetWithIcon(IconButton, Icons.copy_rounded)).onPressed,
        isNull,
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
      t.dispose();
    },
  );
}
