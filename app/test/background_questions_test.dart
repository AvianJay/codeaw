import 'package:codeaw/acp/jsonrpc.dart';
import 'package:codeaw/app_state.dart';
import 'package:codeaw/data/bridge_client.dart';
import 'package:codeaw/data/host.dart';
import 'package:codeaw/data/models.dart';
import 'package:codeaw/data/session_controller.dart';
import 'package:codeaw/data/timeline.dart';
import 'package:codeaw/ui/chat/chat_page.dart';
import 'package:codeaw/ui/common/widgets.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class _Client extends BridgeClient {
  _Client() : super(HostConfig(name: 't', urls: ['ws://localhost/acp'], token: 't', deviceId: 'd', deviceName: 'd'));
  final calls = <(String, Map<String, dynamic>?)>[];
  bool blocked = false;
  @override
  Future<dynamic> request(String method, [Map<String, dynamic>? params]) async {
    calls.add((method, params));
    if (blocked && method == '_codeaw/session/release_prompt') return <String, dynamic>{'released': false, 'reason': 'blocked'};
    return <String, dynamic>{'released': true};
  }
}

Map<String, dynamic> _ask(String id, String message, {required bool background}) => {
  'mode': 'form',
  'message': message,
  'requestedSchema': {
    'type': 'object',
    'properties': {
      'answer': {'type': 'string', 'title': '答案'},
    },
    'required': ['answer'],
  },
  '_meta': {
    'codeaw': {'requestId': id, if (background) 'background': true, if (background) 'questionId': id},
  },
};

void _user(Timeline t, String text, Map<String, dynamic> codeaw, {String id = 'p1'}) =>
    t.apply('session/update', {
      'update': {
        'sessionUpdate': 'user_message_chunk',
        'messageId': id,
        'content': {'type': 'text', 'text': text},
        '_meta': {'codeaw': {'promptId': id, ...codeaw}},
      },
    });

void _event(Timeline t, Map<String, dynamic> event) => t.apply('_codeaw/event', {'event': event});

void main() {
  const id = 'companion:home';

  Future<(_Client, SessionController)> open(WidgetTester tester, [void Function(Timeline)? seed]) async {
    final client = _Client()..status = ConnStatus.online;
    final state = AppState(HostStore(), openSession: (_) {})
      ..client = client
      ..hub = SessionHub(client);
    addTearDown(state.dispose);
    final controller = state.hub!.adopt(id, '', {});
    seed?.call(controller.timeline);
    await tester.pumpWidget(AppScope(state: state, child: const MaterialApp(home: ChatPage(sessionId: id))));
    await tester.pump();
    return (client, controller);
  }

  test('held and answers survive a snapshot, and a resumed prompt is no longer held', () {
    final t = Timeline();
    _user(t, 'later', {'queued': true, 'held': 'failed'});
    _user(t, 'raw answer', {
      'queued': true,
      'answer': {'questionId': 'q', 'question': '用哪個？', 'action': 'accept', 'answer': ['A', 'B']},
    }, id: 'p2');
    final copy = Timeline.fromSnapshot(t.toSnapshot());
    final items = copy.items.whereType<MessageItem>().toList();
    expect(items[0].held, 'failed');
    expect(items[1].answerText, 'A、B');
    expect(items[1].canEdit, isFalse);
    _user(copy, '', {'held': null});
    expect(copy.items.whereType<MessageItem>().first.held, isNull);
  });

  test('a lost insertion acknowledgement remains an unknown answer, not a cancelled queue item', () {
    final t = Timeline();
    _user(t, 'Answer: A', {
      'queued': true,
      'steered': false,
      'answer': {'questionId': 'q', 'question': 'Which?', 'action': 'accept', 'answer': 'A'},
    });
    _event(t, {'type': 'prompt_receipt', 'promptId': 'p1', 'status': 'received'});
    _user(t, '', {'queued': false, 'steered': false});
    _event(t, {'type': 'prompt_receipt', 'promptId': 'p1', 'status': 'unknown'});
    final item = Timeline.fromSnapshot(t.toSnapshot()).items.whereType<MessageItem>().single;
    expect(item.queued, isFalse);
    expect(item.dequeued, isNull);
    expect(item.receipt, 'unknown');
    expect(item.answerText, 'A');
    expect(item.text, 'Answer: A');
  });

  test('a background question keeps its answer and expiry', () {
    final t = Timeline();
    _event(t, {'type': 'elicitation_request', 'requestId': 'q', 'request': _ask('q', '選哪個？', background: true)});
    _event(t, {'type': 'elicitation_request', 'requestId': 'r', 'request': _ask('r', '還要嗎？', background: true)});
    _event(t, {'type': 'elicitation_resolved', 'requestId': 'q', 'action': 'accept', 'answer': '甲'});
    _event(t, {'type': 'elicitation_resolved', 'requestId': 'r', 'action': 'cancel', 'expired': true});
    final copy = Timeline.fromSnapshot(t.toSnapshot());
    final items = copy.items.whereType<ElicitationItem>().toList();
    expect(items.every((e) => e.background), isTrue);
    expect(items[0].answer, '甲');
    expect(items[1].expired, isTrue);
  });

  test('session info counts open questions', () {
    final s = SessionSummary.fromJson({
      'sessionId': id,
      '_meta': {'codeaw': {'agentId': 'x', 'state': 'idle', 'questions': 2}},
    });
    expect(s.questions, 2);
  });

  testWidgets('an idle chat still says it waits for answers', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: Column(children: [
      StateBadge(state: 'idle', pending: 0, questions: 2),
      StateBadge(state: 'running', pending: 0, queued: 1, questions: 1),
    ])));
    expect(find.text('待回答 ×2'), findsOneWidget);
    expect(find.text('執行中 · 排隊 1 · 待回答 1'), findsOneWidget);
  });

  testWidgets('a held prompt says why and can be sent now', (tester) async {
    final (client, controller) = await open(tester, (t) =>
        _user(t, '接著跑測試', {'queued': true, 'held': 'restart', 'sourceSessionId': 'codex:a'}));
    expect(find.textContaining('電腦端重新啟動，已暫停'), findsOneWidget);
    await tester.tap(find.text('立即送出'));
    await tester.pump();
    expect(client.calls.where((c) => c.$1 == '_codeaw/session/release_prompt').single.$2,
        {'sessionId': id, 'promptId': 'p1'});
    controller.onMessage(SessionMessage('session/update', {
      'sessionId': id,
      'update': {
        'sessionUpdate': 'user_message_chunk', 'messageId': 'p1',
        'content': {'type': 'text', 'text': ''},
        '_meta': {'codeaw': {'promptId': 'p1', 'held': null}},
      },
    }));
    await tester.pump(const Duration(seconds: 3));
    expect(find.text('立即送出'), findsNothing);
  });

  testWidgets('a blocked release explains the earlier queue and leaves send-now available', (tester) async {
    final (client, controller) = await open(tester, (t) => _user(t, 'Later', {'queued': true, 'held': 'restart'}));
    client.blocked = true;
    final toast = controller.toasts.first;
    await tester.tap(find.text('立即送出'));
    await tester.pump();
    expect(await toast, contains('前面還有排隊中的訊息'));
    expect(find.text('立即送出'), findsOneWidget);
    expect(controller.timeline.items.whereType<MessageItem>().single.held, 'restart');
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('what the agent waits for comes before a background question', (tester) async {
    final (_, controller) = await open(tester);
    final later = CancelToken(), now = CancelToken();
    controller.onServerRequest('elicitation/create', {'sessionId': id, ..._ask('q', '晚點再答', background: true)}, later);
    await tester.pump();
    expect(controller.blocking, isEmpty);
    expect(find.textContaining('晚點再答'), findsWidgets);
    expect(find.text('Agent 正繼續工作，可以稍後回答'), findsWidgets);
    controller.onServerRequest('elicitation/create', {'sessionId': id, ..._ask('b', '現在要答', background: false)}, now);
    await tester.pump();
    expect(controller.blocking.single.requestId, 'b');
    expect(find.textContaining('現在要答'), findsWidgets);
    later.cancel();
    now.cancel();
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('a rejected background answer visibly reopens under the same question ID', (tester) async {
    final (_, controller) = await open(tester);
    final request = _ask('q', '再試一次？', background: true);
    final first = controller.onServerRequest('elicitation/create', request, CancelToken());
    controller.answerElicitation(controller.pending['q']!, 'accept', {'answer': 'invalid'});
    final toast = controller.toasts.first;
    final retry = controller.onServerRequest('elicitation/create', {
      ...request,
      '_meta': {'codeaw': {'requestId': 'q', 'background': true, 'validationError': '請縮短後再送出'}},
    }, CancelToken());
    await first;
    await tester.pump();
    expect(await toast, '請縮短後再送出');
    expect(controller.pending['q']?.isBackground, isTrue);
    controller.answerElicitation(controller.pending['q']!, 'accept', {'answer': 'corrected'});
    expect(await retry, {'action': 'accept', 'content': {'answer': 'corrected'}});
    await tester.pump(const Duration(seconds: 5));
  });
}
