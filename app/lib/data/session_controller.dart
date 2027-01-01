import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;

import '../acp/jsonrpc.dart';
import '../util/uuid.dart';
import 'bridge_client.dart';
import 'mentions.dart';
import 'model_family.dart';
import 'memory_api.dart';
import 'models.dart';
import 'history_cache.dart';
import 'timeline.dart';

/// Replay sizes negotiated with the bridge. Data saver trades taps for bytes:
/// smaller history pages and tool output above 2 KiB fetched on expansion.
const historyPageBytes = 192 * 1024;
const dataSaverPageBytes = 48 * 1024;
const dataSaverToolBytes = 2 * 1024;

/// The chat created by editing a sent message.
typedef EditBranch = ({String sessionId, String cwd, bool replaced});

/// User-facing reason the bridge refused to branch from a message.
String editErrorText(RpcError e) {
  if (e.code == RpcError.methodNotFound) return '請先更新電腦 bridge，才能編輯已送出的訊息';
  final detail = e.detail;
  if (detail.contains('only the first message')) {
    return '這個 agent 只能編輯第一則訊息；從中間編輯需要 Claude Code（adapter 0.71 以上）或 Codex（adapter 1.8 以上）';
  }
  if (detail.contains('busy')) return '請先停止目前的回合，再編輯訊息';
  if (detail.contains('inserted into a running turn')) return '插入回合中的訊息無法編輯';
  if (detail.contains('has not started')) return '這則訊息尚未開始處理，請改用「取消待送訊息」';
  if (detail.contains('no message ids')) return 'Agent 沒有提供之前訊息的 ID，無法從這裡分岔';
  if (detail.contains('Codex desktop')) return 'Codex 桌面同步的聊天無法在 Codeaw 編輯訊息';
  if (detail.contains('not in the chat history')) return '找不到這則訊息，請重新載入聊天後再試';
  return detail;
}

/// A permission or elicitation request the bridge is waiting on.
class PendingRequest {
  PendingRequest(this.method, this.params, this.token);
  final String method;
  final Map<String, dynamic> params;
  final CancelToken token;
  final _answer = Completer<Object?>();

  String get requestId =>
      ((params['_meta'] as Map?)?['codeaw'] as Map?)?['requestId'] as String? ??
      '';
  bool get isPermission => method == 'session/request_permission';

  /// The agent does not wait for this answer, so nothing else should either.
  bool get isBackground =>
      ((params['_meta'] as Map?)?['codeaw'] as Map?)?['background'] == true;
  Map<String, dynamic> get toolCall =>
      params['toolCall'] as Map<String, dynamic>? ?? const {};
  List<Map<String, dynamic>> get options =>
      (params['options'] as List? ?? const [])
          .whereType<Map<String, dynamic>>()
          .toList();
  String get title => isPermission
      ? (toolCall['title'] as String? ?? '工具呼叫')
      : (params['message'] as String? ?? '需要你的回覆');
}

/// Everything about one open session: its timeline, connection to the bridge's log
/// (lastSeq/epoch for delta replay), open requests, and actions.
class SessionController extends ChangeNotifier {
  SessionController(
    this.client,
    this.sessionId, {
    String? cwd,
    this.projectless = false,
    HistoryCache? cache,
    bool Function()? dataSaver,
  }) : cwd = normalizeBridgePath(cwd ?? ''),
       cache = cache ?? HistoryCache(client.host),
       _dataSaver = dataSaver ?? (() => false) {
    _connSub = client.connected.listen((_) {
      if (_wantAttached) unawaited(attach());
    });
    _lastBridgeAutoAccept = client.autoAccept;
    client.addListener(_onClientChange);
  }

  final BridgeClient client;
  final String sessionId;
  final HistoryCache cache;
  String cwd;
  bool projectless;
  String get displayLocation => projectless ? '無專案' : folderName(cwd);

  /// Unsent text survives navigating between recently opened conversations.
  String draft = '';

  /// Memories and past chats that go to the agent with the next message.
  final memories = <MemoryEntry>[];
  final _promptReceipts = <String, Completer<bool>>{};
  final _removingPrompts = <String>{};
  bool removingPrompt(String id) => _removingPrompts.contains(id);

  /// `@` tokens picked for [draft] → their `file:` URIs.
  final draftMentions = <String, String>{};

  /// The sent message being edited in the composer; sending branches the chat before it.
  MessageItem? editing;

  /// Non-text parts of [editing] (images, embedded files) sent again unless removed.
  final editKeep = <Map<String, dynamic>>[];
  String? _editPromptId;
  String _draftBeforeEdit = '';
  final _mentionsBeforeEdit = <String, String>{};

  /// Message id whose editability the bridge is checking.
  String? checkingEdit;
  bool submittingEdit = false;
  final timeline = Timeline();

  String get agentId => sessionId.split(':').first;
  AgentInfo? get agent => client.agent(agentId);

  int lastSeq = 0;
  String? epoch;
  bool loading = false;
  bool attached = false;
  String? _activeRun;
  bool desktopSync = false;
  bool desktopConnected = false;
  bool get waitingForDesktop =>
      desktopSync && (!attached || loading || !desktopConnected);

  /// Per-chat bridge auto-accept override; null inherits the agent/bridge default.
  AutoAcceptMode? autoAcceptOverride;
  AutoAcceptConfig _lastBridgeAutoAccept = const AutoAcceptConfig();
  AutoAcceptMode get inheritedAutoAccept => client.autoAccept.forAgent(agentId);
  AutoAcceptMode get effectiveAutoAccept => autoAcceptOverride ?? inheritedAutoAccept;
  String? error;
  final pending = <String, PendingRequest>{};

  /// Requests the running turn waits for.
  Iterable<PendingRequest> get blocking =>
      pending.values.where((r) => !r.isBackground);

  /// Older history is paged in from the bridge before this cursor; null when
  /// the timeline starts at the beginning of the conversation.
  int? olderBefore;
  bool loadingOlder = false;
  String? olderError;
  bool get hasOlder => olderBefore != null;

  /// One-shot messages for the UI (snackbars): errors from prompts, config changes, …
  final _toasts = StreamController<String>.broadcast();
  Stream<String> get toasts => _toasts.stream;

  // One-shot visual cues are deliberately absent from the chat log/cache.
  final _motions = StreamController<List<String>>.broadcast();
  Stream<List<String>> get motions => _motions.stream;

  // A temporary pose is independent of the one-shot queue. Never hydrate it
  // from a tool result or attach it to a new turn, page or connection.
  final _poses = StreamController<String>.broadcast();
  Stream<String> get poses => _poses.stream;
  void _clearPose() {
    if (_poses.hasListener && !_poses.isClosed) _poses.add('auto');
  }

  /// Set when the agent stopped a turn because its provider had no quota.
  /// The CpaController clears it by sending a continuation prompt after that
  /// provider becomes available again.
  bool _quotaContinuationPending = false;
  bool _quotaRecoveryReady = false;
  bool get quotaContinuationPending => _quotaContinuationPending;
  void Function(String provider)? onQuotaBlocked;

  bool _wantAttached = false;
  bool _replayingFull = false;
  Timeline? _incoming;
  String? _incomingEpoch;
  int? _incomingBefore;
  final bool Function() _dataSaver;
  Future<void>? _restoring;
  Future<void>? _attaching;
  Timer? _saveTimer;
  int _cacheRevision = 0;
  int _savedRevision = -1;
  Timer? _flushTimer;
  StreamSubscription<void>? _connSub;
  bool _disposed = false;
  bool _historyDeleted = false;

  bool get running => timeline.running;

  List<ConfigOption> get configOptions => (timeline.configOptions ?? const [])
      .map(ConfigOption.new)
      .where((o) => o.type == 'select' || o.type == 'boolean')
      .toList();

  /// The agent's model selector, identified as the composer does.
  ConfigOption? get modelOption =>
      configOptions.where((o) => o.category == 'model' || o.id == 'model').firstOrNull;

  /// The selected model's family: its explicit value first, then its label.
  ModelFamily? get modelFamily {
    final option = modelOption;
    final value = option?.currentValue;
    if (option == null || value == null) return null;
    return modelFamilyOf(value is String ? value : null, label: option.currentLabel);
  }

  /// The CPA provider used by this session, when it can be identified from
  /// the agent or its selected model.
  String? get quotaProvider {
    switch (agentId.toLowerCase()) {
      case 'codex':
      case 'codex-acp':
        return 'codex';
      case 'claude':
      case 'claude-acp':
      case 'claude-code':
        return 'claude';
      case 'antigravity':
      case 'antigravity-acp':
      case 'agy':
        return 'antigravity';
      case 'grok':
        return 'grok';
    }
    return switch (modelFamily) {
      ModelFamily.openai => 'codex',
      ModelFamily.claude => 'claude',
      ModelFamily.gemini => 'antigravity',
      ModelFamily.grok => 'grok',
      null => null,
    };
  }

  /// Codex and GPT models fold their Markdown thought summaries into the turn.
  bool get thoughtSummary => thoughtSummaryFor(agentId, modelFamily);

  void _onClientChange() {
    if (client.status != ConnStatus.online) {
      _abortReplay();
      if (loadingOlder) {
        loadingOlder = false;
        _notify();
      }
    }
    if (client.status != ConnStatus.online && attached) {
      _clearPose();
      attached = false;
      desktopConnected = false;
      // The bridge re-sends still-open requests after we re-attach.
      for (final p in pending.values) {
        p.token.cancel();
      }
      pending.clear();
      _notify();
    }
    if (client.isOnline && _quotaContinuationPending && _quotaRecoveryReady) {
      unawaited(_attemptQuotaContinuation());
    }
    if (client.autoAccept != _lastBridgeAutoAccept) {
      _lastBridgeAutoAccept = client.autoAccept;
      _notify();
    }
  }

  /// Attach to the session: full replay the first time, only missed entries afterwards.
  Future<void> attach() async {
    _wantAttached = true;
    final previous = _attaching;
    if (previous != null) return previous;
    final operation = _attach();
    _attaching = operation;
    try {
      await operation;
    } finally {
      if (identical(_attaching, operation)) _attaching = null;
    }
  }

  Future<void> restore() => _restoring ??= _restore();

  Future<void> _restore() async {
    final saved = await cache.read(sessionId);
    if (_disposed ||
        saved == null ||
        epoch != null ||
        lastSeq != 0 ||
        _replayingFull ||
        timeline.items.isNotEmpty) {
      return;
    }
    try {
      final restored = Timeline.fromSnapshot(
        saved['timeline'] as Map<String, dynamic>,
      );
      final cursor = (saved['lastSeq'] as num).toInt();
      final savedEpoch = saved['epoch'] as String;
      if (cursor < 0 || savedEpoch.isEmpty) return;
      for (final message in restored.items.whereType<MessageItem>()) {
        if (message.optimistic && message.receipt == 'sending') {
          message.receipt = 'unknown';
        }
      }
      timeline.replaceWith(restored);
      lastSeq = cursor;
      epoch = savedEpoch;
      if (cwd.isEmpty) cwd = normalizeBridgePath(saved['cwd'] as String? ?? '');
      projectless = saved['projectless'] == true;
      desktopSync = saved['desktopSync'] == true;
      autoAcceptOverride = AutoAcceptMode.parse(saved['autoAccept']);
      olderBefore = (saved['before'] as num?)?.toInt();
      _savedRevision = _cacheRevision;
      _notify();
    } catch (_) {
      await cache.remove(sessionId);
    }
  }

  Future<void> _attach() async {
    await restore(); // Also restores while offline; never wait for the network to display history.
    if (_disposed || !_wantAttached || !client.isOnline) return;
    loading = true;
    error = null;
    _notify();
    try {
      final resp =
          await client.request('session/load', {
                'sessionId': sessionId,
                'cwd': cwd,
                'mcpServers': const [],
                '_meta': {
                  'codeaw': {
                    'lazyHistory': true,
                    if (_dataSaver()) 'lazyHistoryBytes': dataSaverToolBytes,
                    'pageBytes': _pageBytes,
                    if (epoch != null && lastSeq > 0) ...{
                      'afterSeq': lastSeq,
                      'epoch': epoch,
                    },
                  },
                },
              })
              as Map<String, dynamic>;
      if (_disposed || !_wantAttached) {
        client.notify('_codeaw/session/detach', {'sessionId': sessionId});
        return;
      }
      final m = (resp['_meta'] as Map?)?['codeaw'] as Map? ?? const {};
      desktopSync = m['connection'] == 'desktop';
      desktopConnected = m['desktopConnected'] == true;
      if (_replayingFull) {
        if (m['epoch'] == _incomingEpoch) _completeReplay(m);
      } else if (epoch == null || m['epoch'] == epoch) {
        lastSeq = max(lastSeq, (m['lastSeq'] as num?)?.toInt() ?? 0);
        epoch = m['epoch'] as String? ?? epoch;
      }
      if (m['epoch'] != null && m['epoch'] != epoch) {
        // A live history reset can finish while the original load response is in flight.
        attached = true;
        return;
      }
      timeline.finishReplay();
      if (m['cwd'] is String) cwd = normalizeBridgePath(m['cwd'] as String);
      projectless = m['projectless'] == true;
      if (m.containsKey('autoAccept')) {
        autoAcceptOverride = AutoAcceptMode.parse(m['autoAccept']);
      }
      if (m['title'] is String && timeline.title == null) {
        timeline.title = m['title'] as String;
      }
      if (resp['configOptions'] is List) {
        timeline.configOptions = (resp['configOptions'] as List)
            .whereType<Map<String, dynamic>>()
            .toList();
      }
      if (resp['modes'] is Map) {
        timeline.modes = Map<String, dynamic>.from(resp['modes'] as Map);
      }
      if (m['state'] is String) {
        _activeRun = m['runId'] as String?;
        timeline.setTurnState(
          m['state'] as String,
          startedAt: m['turnStartedAt'] as num?,
          promptId: m['turnPromptId'] as String?,
        );
      }
      timeline.queued = (m['queued'] as num?)?.toInt() ?? timeline.queued;
      attached = true;
      _scheduleSave();
    } on RpcError catch (e) {
      error = e.detail;
    } catch (e) {
      error = '$e';
    } finally {
      loading = false;
      if (!_disposed) {
        if (!attached) _abortReplay();
        timeline.flush();
      }
      _notify();
    }
  }

  /// Stop receiving live updates (screen closed). The log keeps going on the bridge.
  void detach() {
    _clearPose();
    _wantAttached = false;
    if (attached || loading) {
      client.notify('_codeaw/session/detach', {'sessionId': sessionId});
    }
    attached = false;
  }

  void onMessage(SessionMessage msg) {
    if (_disposed) return;
    if (msg.method == '_codeaw/companion/pose') {
      final mode = msg.params['mode'];
      if (agentId == 'companion' && msg.sessionId == sessionId && attached && !loading &&
          !_replayingFull && client.isOnline && client.isViewing(sessionId) &&
          timeline.state == 'running' && blocking.isEmpty && error == null &&
          _activeRun != null && msg.params['runId'] == _activeRun && mode is String) {
        _poses.add(mode);
      }
      return;
    }
    if (msg.method == '_codeaw/companion/play') {
      final actions = msg.params['actions'];
      if (agentId == 'companion' && msg.sessionId == sessionId && !_replayingFull &&
          actions is List && actions.isNotEmpty && actions.length <= 4 && actions.every((v) => v is String)) {
        _motions.add(List<String>.from(actions));
      }
      return;
    }
    if (msg.method == '_codeaw/history/page') {
      _applyOlderPage(msg.params);
      return;
    }
    if (msg.method == '_codeaw/session/auto_accept') {
      autoAcceptOverride = AutoAcceptMode.parse(msg.params['mode']);
      _scheduleSave();
      _notify();
      return;
    }
    if (msg.method == '_codeaw/replay') {
      if (msg.params['mode'] == 'full') {
        _clearPose();
        _incoming = Timeline();
        _incomingEpoch = msg.params['epoch'] as String?;
        _incomingBefore = (msg.params['before'] as num?)?.toInt();
        _replayingFull = true;
      } else if (msg.params['mode'] == 'complete') {
        // Live replays learn their page cursor once the rebuilt log is sent.
        if (msg.params['before'] is num) _incomingBefore = (msg.params['before'] as num).toInt();
        if (_replayingFull && msg.params['epoch'] == _incomingEpoch) {
          _completeReplay(msg.params);
        }
        _notify();
      } else {
        epoch = msg.params['epoch'] as String? ?? epoch;
      }
      return;
    }
    final seq =
        (((msg.params['_meta'] as Map?)?['codeaw'] as Map?)?['seq'] as num?)
            ?.toInt();
    if (!_replayingFull && seq != null) {
      if (seq <= lastSeq) return; // already seen (overlapping replay)
      lastSeq = seq;
    }
    if (msg.method == '_codeaw/event') {
      final event = msg.params['event'] as Map?;
      if (event?['type'] == 'error') _clearPose();
      if (event?['type'] == 'state') {
        if (event?['state'] != 'running' || event?['runId'] != _activeRun) _clearPose();
        _activeRun = event?['state'] == 'idle' ? null : event?['runId'] as String?;
      }
      if (event?['type'] == 'error' && _isQuotaError(event?['message'])) {
        _markQuotaBlocked();
      }
      if (event?['type'] == 'prompt_receipt' &&
          ['received', 'read'].contains(event?['status'])) {
        final receipt = _promptReceipts[event?['promptId']];
        if (receipt != null && !receipt.isCompleted) receipt.complete(true);
      }
      if (event?['type'] == 'dequeued' && event?['cancelled'] == true) {
        final receipt = _promptReceipts[event?['promptId']];
        if (receipt != null && !receipt.isCompleted) receipt.complete(true);
      }
      if (event?['type'] == 'state' && event?['connection'] == 'desktop') {
        desktopSync = true;
        desktopConnected = event?['desktopConnected'] == true;
      }
      if (event?['type'] == 'state' &&
          event?['state'] == 'idle' &&
          _quotaContinuationPending &&
          _quotaRecoveryReady) {
        unawaited(_attemptQuotaContinuation());
      }
    }
    (_incoming ?? timeline).apply(msg.method, msg.params);
    if (!_replayingFull) {
      _scheduleFlush();
      _scheduleSave();
    }
  }

  void _completeReplay(Map params) {
    final incoming = _incoming;
    if (incoming == null) return;
    timeline.replaceWith(incoming);
    epoch = _incomingEpoch;
    lastSeq = (params['lastSeq'] as num?)?.toInt() ?? 0;
    olderBefore = _incomingBefore;
    olderError = null;
    loadingOlder = false;
    _incoming = null;
    _incomingEpoch = null;
    _incomingBefore = null;
    _replayingFull = false;
    _scheduleSave();
  }

  void _abortReplay() {
    _incoming = null;
    _incomingEpoch = null;
    _incomingBefore = null;
    _replayingFull = false;
  }

  void _scheduleSave() {
    if (_disposed || _historyDeleted) return;
    _cacheRevision++;
    _saveTimer ??= Timer(const Duration(seconds: 2), () {
      _saveTimer = null;
      unawaited(persist());
    });
  }

  /// Background/eviction saves use the same complete cursor as the visible snapshot.
  Future<void> persist() async {
    _saveTimer?.cancel();
    _saveTimer = null;
    if (_historyDeleted || _replayingFull || epoch == null || _savedRevision == _cacheRevision) {
      return;
    }
    _savedRevision = _cacheRevision;
    await cache.write(sessionId, {
      'epoch': epoch,
      'lastSeq': lastSeq,
      'cwd': cwd,
      'projectless': projectless,
      'desktopSync': desktopSync,
      if (autoAcceptOverride != null) 'autoAccept': autoAcceptOverride!.id,
      'before': olderBefore,
      'timeline': timeline.toSnapshot(),
    });
  }

  int get _pageBytes => _dataSaver() ? dataSaverPageBytes : historyPageBytes;

  /// Requests the page before the oldest loaded message. The bridge sends it as a
  /// notification in order with live updates; see [_applyOlderPage].
  Future<void> loadOlder() async {
    final before = olderBefore;
    if (_disposed || before == null || loadingOlder || !attached || _replayingFull || !client.isOnline) return;
    loadingOlder = true;
    olderError = null;
    _notify();
    try {
      await client.request('_codeaw/history/page', {
        'sessionId': sessionId,
        'epoch': epoch,
        'before': before,
        'pageBytes': _pageBytes,
      });
    } catch (e) {
      if (_disposed || olderBefore != before || !loadingOlder) return;
      loadingOlder = false;
      olderError = e is RpcError && e.code != RpcError.connectionClosed ? '無法載入較早的訊息，點此重試' : null;
      _notify();
    }
  }

  void _applyOlderPage(Map<String, dynamic> params) {
    final requested = (params['requested'] as num?)?.toInt();
    if (_replayingFull || params['epoch'] != epoch || requested == null || requested != olderBefore) return;
    final page = Timeline(anonScope: 'p$requested:');
    for (final entry in (params['entries'] as List? ?? const []).whereType<Map<String, dynamic>>()) {
      final meta = {
        'codeaw': {'seq': entry['seq'], 't': entry['t']},
      };
      if (entry['update'] is Map<String, dynamic>) {
        page.apply('session/update', {'update': entry['update'], '_meta': meta});
      } else if (entry['event'] is Map<String, dynamic>) {
        page.apply('_codeaw/event', {'event': entry['event'], '_meta': meta});
      }
    }
    timeline.prependHistory(page);
    olderBefore = (params['before'] as num?)?.toInt();
    loadingOlder = false;
    olderError = null;
    _scheduleSave();
    _notify();
  }

  Future<void> loadToolDetails(ToolItem tool) async {
    if (!tool.detailsDeferred || tool.loadingDetails) return;
    tool.loadingDetails = true;
    tool.detailError = null;
    tool.markDirty();
    tool.flush();
    final requestedEpoch = epoch;
    try {
      final response =
          await client.request('_codeaw/history/tool', {
                'sessionId': sessionId,
                'epoch': requestedEpoch,
                'toolCallId': tool.toolCallId,
              })
              as Map;
      if (_disposed ||
          epoch != requestedEpoch ||
          response['epoch'] != epoch ||
          !timeline.items.contains(tool)) {
        return;
      }
      final seq = (response['seq'] as num).toInt();
      if (seq < tool.activityRevision) throw StateError('工具仍在更新，請重試');
      tool.content = null;
      tool.rawOutput = null;
      tool.terminalOutput = '';
      tool.meta.clear();
      timeline.apply('session/update', {
        'update': {
          ...Map<String, dynamic>.from(response['update'] as Map),
          'sessionUpdate': 'tool_call',
        },
        '_meta': {
          'codeaw': {'seq': seq, 't': response['t']},
        },
      });
      tool.hydratedThroughSeq = seq;
      tool.deferredSeq = null;
      tool.deferredDiff = false;
      tool.deferredExitCode = null;
      timeline.flush();
      _scheduleSave();
    } catch (_) {
      if (!_disposed) {
        tool.detailError = client.isOnline ? '無法讀取完整輸出，點此重試' : '連上電腦後可讀取完整輸出';
      }
    } finally {
      tool.loadingDetails = false;
      if (!_disposed) {
        tool.markDirty();
        tool.flush();
      }
    }
  }

  void _scheduleFlush() {
    _flushTimer ??= Timer(const Duration(milliseconds: 50), () {
      _flushTimer = null;
      timeline.flush();
    });
  }

  Future<Object?> onServerRequest(
    String method,
    Map<String, dynamic> params,
    CancelToken token,
  ) async {
    final req = PendingRequest(method, params, token);
    final id = req.requestId.isEmpty
        ? '${DateTime.now().microsecondsSinceEpoch}'
        : req.requestId;
    _clearPose();
    pending[id] = req;
    final validation = ((params['_meta'] as Map?)?['codeaw'] as Map?)?['validationError'];
    if (req.isBackground && validation is String) _toast(validation);
    _notify();
    try {
      return await Future.any([
        req._answer.future,
        token.whenCancelled.then((_) => null),
      ]);
    } finally {
      // A rejected form can be reissued under the same durable question ID.
      if (identical(pending[id], req)) pending.remove(id);
      _notify();
    }
  }

  void answerPermission(PendingRequest req, String? optionId) {
    if (req.token.isCancelled || req._answer.isCompleted) return;
    req._answer.complete({
      'outcome': optionId == null
          ? {'outcome': 'cancelled'}
          : {'outcome': 'selected', 'optionId': optionId},
    });
  }

  void answerElicitation(
    PendingRequest req,
    String action, [
    Map<String, dynamic>? content,
  ]) {
    if (req.token.isCancelled || req._answer.isCompleted) return;
    req._answer.complete({
      'action': action,
      if (content != null && action == 'accept') 'content': content,
    });
  }

  static bool _isQuotaError(Object? value) {
    final text = '$value'.toLowerCase();
    return RegExp(
      r'quota|rate[ -]?limit|429|too many requests|resource exhausted|insufficient (?:credit|quota)|usage limit|capacity|配額|額度|限流|用量|超過上限',
    ).hasMatch(text);
  }

  void _markQuotaBlocked() {
    if (_disposed || client.managedQuota) return;
    _quotaContinuationPending = true;
    _quotaRecoveryReady = false;
    final provider = quotaProvider;
    if (provider != null) onQuotaBlocked?.call(provider);
    _notify();
  }

  /// Called by the shared CPA poller when this session's provider becomes
  /// available after a quota error. A normal user send clears the pending
  /// marker, so this never adds an unsolicited continuation to a new prompt.
  Future<bool> continueAfterQuota() async {
    _quotaRecoveryReady = true;
    return _attemptQuotaContinuation();
  }

  Future<bool> _attemptQuotaContinuation() async {
    if (client.managedQuota ||
        !_quotaContinuationPending ||
        _disposed ||
        !client.isOnline ||
        waitingForDesktop ||
        running ||
        blocking.isNotEmpty ||
        timeline.queued > 0) {
      return false;
    }
    _quotaContinuationPending = false;
    _quotaRecoveryReady = false;
    _notify();
    _toast('額度已恢復，正在自動傳送「繼續」');
    return send([
      {'type': 'text', 'text': '繼續'},
    ], autoContinue: true);
  }

  /// Sends a prompt. While a turn runs it is steered into it (agents that support it) or queued.
  Future<bool> send(
    List<Map<String, dynamic>> blocks, {
    bool queue = false,
    bool autoContinue = false,
    List<String> memoryRefs = const [],
  }) async {
    if (waitingForDesktop) {
      _toast('等待 Codex 桌面恢復連線；草稿已保留');
      return false;
    }
    if (!autoContinue) {
      _quotaContinuationPending = false;
      _quotaRecoveryReady = false;
    }
    final promptId = requestUuid();
    final receipt = Completer<bool>();
    _promptReceipts[promptId] = receipt;
    timeline.addPendingPrompt(promptId, blocks);
    final sent = () async {
      try {
        await client.request('session/prompt', {
          'sessionId': sessionId,
          'prompt': blocks,
          '_meta': {
            'codeaw': {
              'clientPromptId': promptId,
              if (queue) 'delivery': 'queue',
              if (memoryRefs.isNotEmpty) 'memoryRefs': memoryRefs,
            },
          },
        });
        return true;
      } on RpcError catch (e) {
        if (_disposed) return true;
        if (_isQuotaError(e.detail)) _markQuotaBlocked();
        if (e.code == RpcError.connectionClosed) {
          if (!receipt.isCompleted) {
            _toast('連線中斷，送出結果待確認；請先查看聊天紀錄，避免重複傳送');
            timeline.apply('_codeaw/event', {
              'event': {
                'type': 'prompt_receipt',
                'promptId': promptId,
                'status': 'unknown',
              },
            });
            timeline.flush();
          }
          // An interrupted turn RPC does not mean the bridge rejected the prompt.
          // Replay will reconcile it; never resurrect possibly accepted text.
          return true;
        }
        _toast(e.detail);
      } catch (e) {
        if (_disposed) return true;
        if (_isQuotaError(e)) _markQuotaBlocked();
        _toast('$e');
      }
      timeline.apply('_codeaw/event', {
        'event': {
          'type': 'prompt_receipt',
          'promptId': promptId,
          'status': 'failed',
        },
      });
      timeline.flush();
      return false;
    }();
    unawaited(sent.whenComplete(() => _promptReceipts.remove(promptId)));
    return Future.any([receipt.future, sent]);
  }

  void cancel() {
    final run = _activeRun;
    if (run == null || !client.supportsInbox) {
      client.notify('session/cancel', {'sessionId': sessionId});
      return;
    }
    unawaited(_cancelRun(run));
  }

  Future<void> _cancelRun(String run) async {
    try {
      await client.request('_codeaw/runs/cancel', {'sessionId': sessionId, 'runId': run});
    } catch (_) {
      // Never widen a failed cancellation to the entire session queue.
      if (!_disposed) _toast('無法停止此回合，請重新整理後再試');
    }
  }

  /// Withdraw one pending message. Never falls back to stopping the whole turn.
  Future<bool> removePrompt(MessageItem prompt) async {
    final id = prompt.promptId;
    if (id == null ||
        !prompt.canRemovePending ||
        !client.isOnline ||
        !_removingPrompts.add(id)) {
      return false;
    }
    _notify();
    try {
      final response =
          await client.request('_codeaw/session/remove_prompt', {
                'sessionId': sessionId,
                'promptId': id,
              })
              as Map;
      if (response['removed'] != true) {
        // The receipt that says so was missed (sent while reconnecting); take the
        // bridge's word now, or the button stays and fails on every press.
        timeline.apply('_codeaw/event', {
          'event': {'type': 'prompt_receipt', 'promptId': id, 'status': 'read'},
        });
        timeline.flush();
        _scheduleSave();
        _toast('這則訊息已開始處理，無法取消待送');
        return false;
      }
      final params = <String, dynamic>{
        'event': {
          'type': 'dequeued',
          'promptId': id,
          'cancelled': true,
          'removed': true,
        },
      };
      timeline.apply('_codeaw/event', params);
      _incoming?.apply('_codeaw/event', params);
      timeline.flush();
      final receipt = _promptReceipts[id];
      if (receipt != null && !receipt.isCompleted) receipt.complete(true);
      _scheduleSave();
      return true;
    } on RpcError catch (e) {
      _toast(
        e.code == RpcError.methodNotFound ? '請先更新電腦 bridge，才能取消待送訊息' : e.detail,
      );
      return false;
    } catch (e) {
      _toast('取消失敗：$e');
      return false;
    } finally {
      _removingPrompts.remove(id);
      _notify();
    }
  }

  /// Starts a prompt the bridge holds back because the turn before it did not finish.
  Future<void> releasePrompt(MessageItem prompt) async {
    final id = prompt.promptId;
    if (id == null || !client.isOnline || !_removingPrompts.add(id)) return;
    _notify();
    try {
      final response =
          await client.request('_codeaw/session/release_prompt', {
                'sessionId': sessionId,
                'promptId': id,
              })
              as Map;
      if (response['released'] != true) {
        _toast(response['reason'] == 'blocked' ? '前面還有排隊中的訊息，請先送出或撤回' : '這則訊息已不在佇列中');
      }
    } on RpcError catch (e) {
      _toast(e.detail);
    } catch (e) {
      _toast('送出失敗：$e');
    } finally {
      _removingPrompts.remove(id);
      _notify();
    }
  }

  /// Whether [m] offers editing; the bridge has the final say when it is opened.
  bool canEdit(MessageItem m) =>
      client.supportsPromptEditing && client.isOnline && attached && !desktopSync && !running &&
      blocking.isEmpty && timeline.queued == 0 && m.canEdit;

  /// Puts [m] into the composer for editing once the bridge confirms it can branch there.
  Future<void> startEdit(MessageItem m) async {
    if (!canEdit(m) || checkingEdit != null || submittingEdit) return;
    checkingEdit = m.mid;
    _notify();
    try {
      await client.request('_codeaw/session/fork', {'sessionId': sessionId, 'messageId': m.mid, 'dryRun': true});
    } on RpcError catch (e) {
      _toast(e.code == RpcError.connectionClosed ? '連線中斷，請稍後再試' : editErrorText(e));
      return;
    } catch (e) {
      _toast('$e');
      return;
    } finally {
      checkingEdit = null;
      _notify();
    }
    if (_disposed || running) return;
    if (editing == null) {
      _draftBeforeEdit = draft;
      _mentionsBeforeEdit
        ..clear()
        ..addAll(draftMentions);
    }
    editing = m;
    _editPromptId = requestUuid();
    draft = m.promptText;
    draftMentions
      ..clear()
      ..addAll(m.mentions);
    editKeep
      ..clear()
      ..addAll(m.parts.where((p) => p['type'] != 'text' && p['type'] != 'resource_link').map(Map<String, dynamic>.of));
    _notify();
  }

  /// Leaves edit mode and brings back the draft that was there before.
  void cancelEdit() {
    if (editing == null || submittingEdit) return;
    _endEdit();
    _notify();
  }

  void _endEdit() {
    editing = null;
    _editPromptId = null;
    editKeep.clear();
    draft = _draftBeforeEdit;
    draftMentions
      ..clear()
      ..addAll(_mentionsBeforeEdit);
  }

  /// Sends the edited message: the bridge branches the chat before [editing] and
  /// starts a turn there. Retries reuse the same prompt id, so they never branch twice.
  Future<EditBranch?> submitEdit(List<Map<String, dynamic>> blocks, {required bool replace}) async {
    final m = editing, promptId = _editPromptId;
    if (m == null || promptId == null || submittingEdit || blocks.isEmpty) return null;
    submittingEdit = true;
    _notify();
    try {
      final r =
          await client.request('_codeaw/session/fork', {
                'sessionId': sessionId,
                'messageId': m.mid,
                'prompt': blocks,
                'clientPromptId': promptId,
                if (replace) 'replace': true,
              })
              as Map<String, dynamic>;
      final meta = (r['_meta'] as Map?)?['codeaw'] as Map? ?? const {};
      if (!_disposed) _endEdit();
      return (sessionId: r['sessionId'] as String, cwd: normalizeBridgePath(meta['cwd'] as String? ?? cwd), replaced: r['replaced'] == true);
    } on RpcError catch (e) {
      _toast(e.code == RpcError.connectionClosed ? '連線中斷，結果待確認；重新連線後再送出一次，不會重複建立分支' : editErrorText(e));
      return null;
    } catch (e) {
      _toast('$e');
      return null;
    } finally {
      submittingEdit = false;
      _notify();
    }
  }

  void reusePrompt(MessageItem prompt) {
    draft = draft.trim().isEmpty ? prompt.promptText : '$draft\n\n${prompt.promptText}';
    draftMentions.addAll(prompt.mentions);
    _notify();
    _toast('已填入原提示，可編輯後傳送');
  }

  bool _fileSearchMissing = false;

  /// Files and folders under [cwd] for `@` mentions. Bridges without
  /// `_codeaw/fs/search` complete one folder level at a time instead.
  Future<List<FileSuggestion>> searchFiles(String query) async {
    if (cwd.isEmpty) return const [];
    if (!_fileSearchMissing) {
      try {
        final r = await client.request('_codeaw/fs/search', {'cwd': cwd, 'query': query, 'limit': 40}) as Map<String, dynamic>;
        return [for (final f in (r['files'] as List? ?? const []).whereType<Map>()) FileSuggestion.fromJson(f)];
      } on RpcError catch (e) {
        if (e.code != RpcError.methodNotFound) rethrow;
        _fileSearchMissing = true;
      }
    }
    final slash = query.lastIndexOf('/');
    final folder = slash < 0 ? '' : query.substring(0, slash);
    final prefix = query.substring(slash + 1).toLowerCase();
    final paths = isWindowsPath(cwd) ? p.windows : p.posix;
    final r = await client.request('_codeaw/fs/list', {'path': paths.joinAll([cwd, ...folder.split('/').where((s) => s.isNotEmpty)])}) as Map<String, dynamic>;
    final matches = [
      for (final e in (r['entries'] as List? ?? const []).whereType<Map>())
        if ('${e['name']}'.toLowerCase().contains(prefix) && (prefix.startsWith('.') || !'${e['name']}'.startsWith('.')))
          FileSuggestion(path: '${e['path']}', relative: folder.isEmpty ? '${e['name']}' : '$folder/${e['name']}', directory: e['type'] == 'dir'),
    ];
    // Name prefixes first; the bridge already lists folders before files.
    return [...matches.where((f) => f.name.toLowerCase().startsWith(prefix)), ...matches.where((f) => !f.name.toLowerCase().startsWith(prefix))].take(40).toList();
  }

  Future<void> setConfig(ConfigOption option, Object value) async {
    try {
      final resp =
          await client.request('session/set_config_option', {
                'sessionId': sessionId,
                'configId': option.id,
                'value': value,
                if (value is bool) 'type': 'boolean',
              })
              as Map<String, dynamic>;
      if (resp['configOptions'] is List) {
        timeline.configOptions = (resp['configOptions'] as List)
            .whereType<Map<String, dynamic>>()
            .toList();
        timeline.flush();
        _notify();
      }
    } on RpcError catch (e) {
      _toast(e.detail);
    }
  }

  Future<void> setAutoAccept(AutoAcceptMode? mode) async {
    try {
      final resp =
          await client.request('_codeaw/session/auto_accept', {
                'sessionId': sessionId,
                'mode': mode?.id,
              })
              as Map<String, dynamic>;
      autoAcceptOverride = AutoAcceptMode.parse(resp['mode']);
      _scheduleSave();
      _notify();
    } on RpcError catch (e) {
      _toast(
        e.code == RpcError.methodNotFound
            ? '請先更新電腦 bridge，才能使用 Bridge 自動接受'
            : e.detail,
      );
    }
  }

  Future<bool> reimport() async {
    try {
      await client.request('_codeaw/session/reimport', {
        'sessionId': sessionId,
      });
      return true;
    } on RpcError catch (e) {
      _toast(e.detail);
      return false;
    }
  }

  Future<bool> closeOnAgent() async {
    try {
      await client.request('session/close', {'sessionId': sessionId});
      if (desktopSync) {
        attached = false;
        desktopConnected = false;
        _notify();
      }
      return true;
    } on RpcError catch (e) {
      _toast(e.detail);
      return false;
    }
  }

  void _toast(String message) {
    if (!_disposed) _toasts.add(message);
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    unawaited(persist());
    _disposed = true;
    detach();
    _flushTimer?.cancel();
    _connSub?.cancel();
    client.removeListener(_onClientChange);
    for (final p in pending.values) {
      p.token.cancel();
    }
    _toasts.close();
    _motions.close();
    _poses.close();
    timeline.dispose();
    super.dispose();
  }
}

/// Routes bridge messages and requests to the open [SessionController]s and keeps a few
/// recently used ones alive so switching back is instant.
class SessionHub {
  SessionHub(this.client, {HistoryCache? cache, bool Function()? dataSaver})
    : cache = cache ?? HistoryCache(client.host),
      _dataSaver = dataSaver ?? (() => false) {
    _sub = client.messages.listen(
      (m) => _controllers[m.sessionId]?.onMessage(m),
    );
    client.onServerRequest = _onServerRequest;
    _activitySub = client.activity.listen((event) {
      if (event['deleted'] == true && event['sessionId'] is String) {
        final id = event['sessionId'] as String;
        if (_held.contains(id)) {
          _deletedWhileHeld.add(id);
        } else {
          unawaited(forget(id));
        }
      }
    });
  }

  final BridgeClient client;
  final HistoryCache cache;
  final bool Function() _dataSaver;
  final _controllers = <String, SessionController>{};
  final _lru = <String>[];
  late final StreamSubscription<SessionMessage> _sub;
  late final StreamSubscription<Map<String, dynamic>> _activitySub;
  static const _keep = 4;
  final _held = <String>{};
  final _deletedWhileHeld = <String>{};
  void Function(String provider)? _onQuotaBlocked;

  set onQuotaBlocked(void Function(String provider)? callback) {
    _onQuotaBlocked = callback;
    for (final controller in _controllers.values) {
      controller.onQuotaBlocked = callback;
    }
  }

  /// Keeps a chat's controller alive while its page navigates away after the chat was
  /// replaced by an edited branch; [release] (from the page's dispose) forgets it then.
  void hold(String sessionId) => _held.add(sessionId);

  void release(String sessionId) {
    if (!_held.remove(sessionId)) return;
    if (_deletedWhileHeld.remove(sessionId)) unawaited(forget(sessionId));
  }

  /// Gives every open chat a chance to continue after its provider's quota
  /// recovered. Each controller keeps its own pending marker and provider
  /// mapping, so unrelated chats are left alone.
  void continueAfterQuota(String provider) {
    for (final controller in _controllers.values) {
      if (controller.quotaProvider == provider) {
        unawaited(controller.continueAfterQuota());
      }
    }
  }

  SessionController open(String sessionId, {String? cwd, bool? projectless}) {
    var c = _controllers[sessionId];
    if (c == null) {
      c = SessionController(client, sessionId, cwd: cwd, projectless: projectless ?? false, cache: cache, dataSaver: _dataSaver);
      c.onQuotaBlocked = _onQuotaBlocked;
      _controllers[sessionId] = c;
      unawaited(c.attach());
    } else {
      if (cwd != null && c.cwd.isEmpty) c.cwd = normalizeBridgePath(cwd);
      if (projectless != null) c.projectless = projectless;
      if (!c.attached && !c.loading) unawaited(c.attach());
    }
    _lru
      ..remove(sessionId)
      ..add(sessionId);
    while (_lru.length > _keep) {
      final old = _lru.removeAt(0);
      _controllers.remove(old)?.dispose();
    }
    return c;
  }

  SessionController? peek(String sessionId) => _controllers[sessionId];

  Future<void> forget(String id) async {
    final controller = _controllers.remove(id);
    if (controller != null) {
      controller._historyDeleted = true;
      controller.dispose();
    }
    _lru.remove(id);
    await cache.remove(id);
  }

  /// A controller for a session just created through `session/new` (already attached).
  SessionController adopt(
    String sessionId,
    String cwd,
    Map<String, dynamic> newSessionResponse,
  ) {
    final c = SessionController(client, sessionId, cwd: cwd, cache: cache, dataSaver: _dataSaver);
    c.onQuotaBlocked = _onQuotaBlocked;
    final m =
        (newSessionResponse['_meta'] as Map?)?['codeaw'] as Map? ?? const {};
    if (m['cwd'] is String) c.cwd = normalizeBridgePath(m['cwd'] as String);
    c.projectless = m['projectless'] == true;
    if (m.containsKey('autoAccept')) {
      c.autoAcceptOverride = AutoAcceptMode.parse(m['autoAccept']);
    }
    c.lastSeq = (m['lastSeq'] as num?)?.toInt() ?? 0;
    c.epoch = m['epoch'] as String?;
    if (newSessionResponse['configOptions'] is List) {
      c.timeline.configOptions = (newSessionResponse['configOptions'] as List)
          .whereType<Map<String, dynamic>>()
          .toList();
    }
    c.attached = true;
    c._wantAttached = true;
    c._restoring = Future.value();
    c._scheduleSave();
    _controllers[sessionId] = c;
    _lru.add(sessionId);
    return c;
  }

  Future<Object?> _onServerRequest(
    String method,
    Map<String, dynamic> params,
    CancelToken token,
  ) async {
    final c = _controllers[params['sessionId']];
    if (c == null) {
      // Not open on this device: leave it to another device (or a later attach).
      await token.whenCancelled;
      return null;
    }
    return c.onServerRequest(method, params, token);
  }

  Future<void> persist() =>
      Future.wait(_controllers.values.map((c) => c.persist()));

  Future<void> clearCache() async {
    for (final c in _controllers.values) {
      c._saveTimer?.cancel();
      c._saveTimer = null;
      c._savedRevision = c._cacheRevision;
    }
    await cache.clear();
  }

  void dispose() {
    _sub.cancel();
    _activitySub.cancel();
    for (final c in _controllers.values) {
      c.dispose();
    }
    _controllers.clear();
  }
}
