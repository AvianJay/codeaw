import 'dart:async';
import 'dart:math';

import 'package:flutter/material.dart';

typedef _Map = Map<String, Object?>;
typedef SharedCall =
    Future<Map<String, Object?>> Function(
      String method,
      Map<String, Object?> params,
    );
typedef LocalSummaries = Future<List<String>> Function();

/// Deliberately isolated from the chat history, tool registry and settings.
/// Preparing a question never sends the item to the model.
typedef SharedQuestion = ({
  String destination,
  Future<String> Function(String question, bool Function() live) send,
});
typedef PrepareSharedQuestion =
    Future<SharedQuestion> Function(Map<String, Object?> selection);

const _kinds = {'memory': '記憶摘要', 'preference': '偏好', 'identity': '共用稱呼'};
const _side = {'codeaw': 'Codeaw', 'tako': 'Tako'};
final _invalid = RegExp(
  r'[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]',
);
final _id = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
);
String _newId() {
  final rng = Random.secure();
  final bytes = List.generate(16, (_) => rng.nextInt(256));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [
    for (var i = 0; i < bytes.length; i++) ...[
      if (const {4, 6, 8, 10}.contains(i)) '-',
      bytes[i].toRadixString(16).padLeft(2, '0'),
    ],
  ].join();
}

String _time(int ms) => DateTime.fromMillisecondsSinceEpoch(
  ms,
).toLocal().toString().substring(0, 16);
bool _valid(String text, String kind) =>
    text.isNotEmpty &&
    text.trim() == text &&
    text.length <= (kind == 'identity' ? 40 : 480) &&
    !_invalid.hasMatch(text);

final class _Item {
  _Item(_Map value)
    : id = value['id'] as String,
      revision = value['revision'] as int,
      kind = value['kind'] as String,
      origin = value['origin'] as String,
      author = value['author'] as String,
      text = value['value'] as String?,
      linked = value['linked'] as bool,
      updated = value['updatedAt'] as int {
    if (value.length != 8 ||
        !value.containsKey('value') ||
        !_id.hasMatch(id) ||
        !_kinds.containsKey(kind) ||
        !_side.containsKey(origin) ||
        !_side.containsKey(author) ||
        revision < 1 ||
        revision > 33 ||
        updated <= 0 ||
        updated > 8640000000000000 ||
        (text == null ? linked : !_valid(text!, kind))) {
      throw const FormatException('Invalid shared item');
    }
  }
  final String id, kind, origin, author;
  final String? text;
  final int revision, updated;
  final bool linked;

  bool succeeds(_Item previous) =>
      kind == previous.kind &&
      origin == previous.origin &&
      revision >= previous.revision &&
      (previous.text != null || text == null) &&
      (revision != previous.revision ||
          (text == previous.text &&
              author == previous.author &&
              updated == previous.updated &&
              (linked || !previous.linked)));
}

/// One explicit, credential-gated collection; no local memory writes, automatic
/// prompt inclusion or use as an instruction. Identical contract in both apps.
class SharedMemoryPage extends StatefulWidget {
  const SharedMemoryPage({
    super.key,
    required this.call,
    required this.side,
    required this.server,
    required this.deviceId,
    required this.grantId,
    required this.summaries,
    this.prepareQuestion,
  });
  final SharedCall call;
  final String server, deviceId, grantId, side;
  final LocalSummaries summaries;
  final PrepareSharedQuestion? prepareQuestion;
  @override
  State<SharedMemoryPage> createState() => _SharedMemoryPageState();
}

class _SharedMemoryPageState extends State<SharedMemoryPage> {
  late final AppLifecycleListener _lifecycle;
  Timer? _refresh, _expiry;
  _Map get _grant => {'grantId': widget.grantId};
  Map<String, _Item>? _records;
  String? _notice;
  int _epoch = 0;
  int? _until;
  bool _active = true, _writing = false, _asking = false, _sending = false;
  bool get _busy => _writing || _asking;
  int _questionEpoch = 0;
  BuildContext? _dialog;
  bool get _live =>
      mounted &&
      _active &&
      _until != null &&
      _until! > DateTime.now().millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onHide: () {
        _active = false;
        _clear();
      },
      onResume: () {
        _active = true;
        unawaited(_load());
      },
    );
    _refresh = Timer.periodic(const Duration(seconds: 20), (_) {
      if (_active && !_writing) unawaited(_load());
    });
    unawaited(_load());
  }

  @override
  void dispose() {
    _refresh?.cancel();
    _expiry?.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  void _clear([String? message]) {
    ++_epoch;
    ++_questionEpoch;
    _expiry?.cancel();
    final dialog = _dialog;
    if (dialog != null &&
        dialog.mounted &&
        ModalRoute.of(dialog)?.isCurrent == true) {
      Navigator.pop(dialog);
    }
    setState(() {
      _records = null;
      _asking = false;
      _sending = false;
      _until = null;
      _notice = message;
      _writing = false;
    });
  }

  Future<T?> _show<T>(Widget Function(BuildContext) build) async {
    if (!_live) return null;
    try {
      return await showDialog<T>(
        context: context,
        builder: (ctx) {
          _dialog = ctx;
          return build(ctx);
        },
      );
    } finally {
      _dialog = null;
    }
  }

  Future<_Map> _call(String method, _Map args) async {
    final result = await widget.call(method, {..._grant, ...args});
    if (result['conflict'] == true) throw const _Conflict();
    if (result['v'] is! int ||
        result['v'] != 1 ||
        result['grantId'] != widget.grantId) {
      throw const FormatException();
    }
    return result;
  }

  Future<void> _load({String? notice}) async {
    if (!_active || !mounted || _writing) return;
    final epoch = ++_epoch;
    try {
      final response = await _call('list', {});
      if (!mounted || !_active || epoch != _epoch) return;
      final until = response['expiresAt'] as int;
      final raw = response['records'] as List<Object?>;
      if (response['deviceId'] != widget.deviceId ||
          response.length != 5 ||
          raw.length > 64 ||
          until <= DateTime.now().millisecondsSinceEpoch ||
          until > 8640000000000000 ||
          (_until != null && _until != until)) {
        throw const FormatException();
      }
      final next = <String, _Item>{};
      for (final json in raw) {
        final item = _Item(json as _Map);
        if (next.containsKey(item.id)) throw const FormatException();
        next[item.id] = item;
      }
      if (_records?.values.any((old) => next[old.id]?.succeeds(old) != true) ==
          true) {
        throw const FormatException();
      }
      final modal = _dialog;
      if (modal != null &&
          modal.mounted &&
          ModalRoute.of(modal)?.isCurrent == true &&
          (_records?.values.any(
                (old) => next[old.id]?.revision != old.revision,
              ) ==
              true)) {
        Navigator.pop(modal);
        notice = '對方已更新，請重新檢視最新版本。';
      }
      _expiry?.cancel();
      _expiry = Timer(
        Duration(milliseconds: until - DateTime.now().millisecondsSinceEpoch),
        () {
          if (mounted) _clear('本次授權已到期。');
        },
      );
      setState(() {
        _records = next;
        _until = until;
        _notice = notice;
      });
    } on Object {
      if (mounted && _active && epoch == _epoch) _clear('無法確認最新狀態，請檢查授權及連線。');
    }
  }

  Future<void> _commit(
    String action, {
    _Item? item,
    String? kind,
    String? text,
  }) async {
    if (!_live || _writing) return;
    final epoch = ++_epoch;
    setState(() => _writing = true);
    final expected = item?.revision ?? 0;
    final id = item?.id ?? _newId();
    String? message;
    try {
      final reply = await _call('change', {
        'v': 1,
        'action': action,
        'id': id,
        'expected': expected,
        if (action != 'accept') 'operation': _newId(),
        if (action == 'put') ...{'kind': kind, 'value': text},
      });
      if (reply.length != 4 ||
          reply['id'] != id ||
          reply['revision'] is! int ||
          reply['revision'] != expected + (action == 'accept' ? 0 : 1)) {
        throw const FormatException();
      }
    } on _Conflict {
      message = '版本衝突、稱呼重複或已達上限。未覆蓋對方的變更，請檢查最新版。';
    } on Object {
      message = '未確認是否送達，已重新查詢，請勿重複送出。';
    } finally {
      if (_live && epoch == _epoch) {
        setState(() => _writing = false);
        await _load(notice: message);
      }
    }
  }

  Future<void> _compose({_Item? item, String initial = ''}) async {
    final result = await _show<({String kind, String text})>(
      (_) => _Editor(
        item: item,
        initial: initial,
        recipient:
            '${widget.server}\n配對：${widget.deviceId}\n收件授權：${widget.grantId}',
      ),
    );
    if (result != null && _live) {
      await _commit('put', item: item, kind: result.kind, text: result.text);
    }
  }

  Future<void> _select() async {
    try {
      // Local-only picker. Only a single edited, reviewed copy may leave.
      final sources = await widget.summaries();
      if (!_live) return;
      final chosen = await _show<String>(
        (ctx) => SimpleDialog(
          title: const Text('選一筆做為草稿'),
          children: [
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 24),
              child: Text('尚未傳送。請在下一步刪除私人資訊。來源與未選取項目不會同步。'),
            ),
            if (sources.isEmpty)
              const Padding(
                padding: EdgeInsets.all(24),
                child: Text('沒有可選取的摘要。'),
              ),
            for (final source in sources)
              SimpleDialogOption(
                onPressed: () => Navigator.pop(ctx, source),
                child: Text(
                  source,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            SimpleDialogOption(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
          ],
        ),
      );
      if (chosen != null && _live) await _compose(initial: chosen);
    } on Object {
      if (mounted && _active) setState(() => _notice = '無法取得本機摘要。');
    }
  }

  Future<void> _review(_Item item) async {
    final action = await _show<String>(
      (ctx) => AlertDialog(
        title: Text('${_kinds[item.kind]} · v${item.revision}'),
        scrollable: true,
        content: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('最初來自 ${_side[item.origin]}，最近由 ${_side[item.author]} 更新。'),
            const SizedBox(height: 12),
            Text(item.text!),
            const SizedBox(height: 12),
            const Text('確認只會連結這一版。它不會自動加入提示詞或改變角色、權限。'),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('關閉'),
          ),
          if (item.author != widget.side && !item.linked)
            FilledButton(
              onPressed: () => Navigator.pop(ctx, 'accept'),
              child: const Text('確認這一版'),
            ),
        ],
      ),
    );
    if (action == 'accept' && _live) await _commit('accept', item: item);
  }

  Future<void> _ask(_Item item) async {
    final prepare = widget.prepareQuestion;
    if (!_live ||
        _busy ||
        !item.linked ||
        item.text == null ||
        item.kind == 'identity' ||
        prepare == null) {
      return;
    }
    final epoch = ++_questionEpoch;
    bool live() =>
        _live &&
        _questionEpoch == epoch &&
        ModalRoute.of(context)?.isCurrent == true &&
        _records?[item.id]?.revision == item.revision &&
        _records?[item.id]?.linked == true &&
        _records?[item.id]?.text == item.text;
    setState(() => _asking = true);
    String? notice;
    try {
      final target = await prepare({
        ..._grant,
        'deviceId': widget.deviceId,
        'id': item.id,
        'expected': item.revision,
        'kind': item.kind,
        'value': item.text,
      });
      if (!live()) return;
      // The dialog shows precisely this revision and destination, never a
      // standing preference. Closing or hiding the page cancels consent.
      final question = await _show<String>(
        (_) => _QuestionDialog(destination: target.destination, item: item),
      );
      if (question == null || !live()) return;
      setState(() => _sending = true);
      final answer = await target.send(question, live);
      if (!live()) return;
      setState(() => _sending = false);
      await _load();
      if (!live()) return;
      await _show<void>(
        (ctx) => AlertDialog(
          title: const Text('助理回覆 · 僅這一次'),
          scrollable: true,
          content: SelectableText(answer),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('關閉'),
            ),
          ],
        ),
      );
    } on Object {
      notice = '未取得回覆。請檢查本機文字模型、授權及版本。不會自動重試。';
    } finally {
      if (mounted && _active && epoch == _questionEpoch) {
        setState(() {
          _sending = false;
          _asking = false;
        });
        if (notice != null) await _load(notice: notice);
      }
    }
  }

  Future<void> _delete(_Item item) async {
    final ok = await _show<bool>(
      (ctx) => AlertDialog(
        title: const Text('從兩端移除共享項目？'),
        content: Text('版本 ${item.revision}。只移除這份共享副本；本機記憶與其版本紀錄不會變動。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('兩端移除'),
          ),
        ],
      ),
    );
    if (ok == true && _live) await _commit('delete', item: item);
  }

  Future<void> _history(_Item item) async {
    final epoch = _epoch;
    try {
      final response = await _call('history', {'id': item.id});
      if (!_live || epoch != _epoch) return;
      final rows = (response['history'] as List<Object?>).cast<_Map>();
      if (response['id'] != item.id || rows.length != item.revision) {
        throw const FormatException();
      }
      final lines = <String>[];
      for (final (i, row) in rows.indexed) {
        if (row.length != 4 ||
            row['revision'] != item.revision - i ||
            !_side.containsKey(row['author']) ||
            !const {'delete', 'put'}.contains(row['action'])) {
          throw const FormatException();
        }
        lines.add(
          'v${row["revision"]} · ${_side[row["author"]]} · ${row["action"] == "put" ? "分享" : "移除"}\n${_time(row["updatedAt"] as int)}',
        );
      }
      await _show<void>(
        (ctx) => SimpleDialog(
          title: const Text('來源與版本'),
          children: [
            for (final line in lines) ListTile(title: Text(line)),
            SimpleDialogOption(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('關閉'),
            ),
          ],
        ),
      );
    } on Object {
      if (_live && epoch == _epoch) await _load(notice: '項目已變更或無法取得版本。');
    }
  }

  Widget _tile(_Item item) {
    final removed = item.text == null;
    final needsReview = !removed && !item.linked && item.author != widget.side;
    final status = removed
        ? '已從兩端移除'
        : needsReview
        ? '待你確認'
        : item.linked
        ? '兩端已連結'
        : '等待對方確認';
    return Card(
      child: Column(
        children: [
          ListTile(
            title: Text('${_kinds[item.kind]} · $status'),
            subtitle: Text(
              'v${item.revision} · ${_side[item.author]} · ${_time(item.updated)}',
            ),
            onTap: removed ? null : () => _review(item),
          ),
          if (!removed && !needsReview)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(item.text!),
              ),
            ),
          Wrap(
            children: [
              if (needsReview)
                TextButton(
                  onPressed: _busy ? null : () => _review(item),
                  child: const Text('檢視'),
                ),
              if (!removed &&
                  item.linked &&
                  item.kind != 'identity' &&
                  widget.prepareQuestion != null)
                TextButton.icon(
                  onPressed: _busy ? null : () => _ask(item),
                  icon: const Icon(Icons.chat_bubble_outline),
                  label: const Text('用這版問助理'),
                ),
              if (!removed && !needsReview && item.revision < 32)
                TextButton(
                  onPressed: _busy ? null : () => _compose(item: item),
                  child: const Text('編輯'),
                ),
              if (!removed)
                TextButton(
                  onPressed: _busy ? null : () => _delete(item),
                  child: const Text('移除'),
                ),
              TextButton(
                onPressed: _busy ? null : () => _history(item),
                child: const Text('來源與版本'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final entries = _records?.values;
    final alias = entries
        ?.where((item) => item.kind == 'identity' && item.linked)
        .firstOrNull
        ?.text;
    return Scaffold(
      appBar: AppBar(
        title: const Text('共享記憶與偏好'),
        actions: [
          IconButton(
            tooltip: '重新整理',
            onPressed: _busy ? null : _load,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              if (alias != null)
                Text('嗨，$alias', style: Theme.of(context).textTheme.titleLarge),
              const Text('只有你明確分享的副本。稱呼是你希望兩邊怎麼稱呼你，不會改動各自的角色、頭像、動畫與語音。'),
              if (_until != null)
                Text('本次授權到 ${_time(_until!)}，到期或撤銷只會停止存取。請在原配對重新授權以讀取保留的副本。'),
              if (_writing || _sending || _records == null && _notice == null)
                const LinearProgressIndicator(),
              if (_notice != null)
                Text(
                  _notice!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              if (entries != null) ...[
                Wrap(
                  spacing: 8,
                  children: [
                    FilledButton.icon(
                      onPressed: _busy ? null : _compose,
                      icon: const Icon(Icons.add),
                      label: const Text('新增共享項目'),
                    ),
                    TextButton(
                      onPressed: _busy ? null : _select,
                      child: const Text('從本機選一筆'),
                    ),
                  ],
                ),
                if (entries.isEmpty) const ListTile(title: Text('尚未分享任何項目')),
                for (final item in entries.where((e) => e.text != null))
                  _tile(item),
                if (entries.any((e) => e.text == null))
                  ExpansionTile(
                    title: const Text('已移除的項目'),
                    children: [
                      for (final item in entries.where((e) => e.text == null))
                        _tile(item),
                    ],
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _QuestionDialog extends StatefulWidget {
  const _QuestionDialog({required this.destination, required this.item});
  final String destination;
  final _Item item;
  @override
  State<_QuestionDialog> createState() => _QuestionDialogState();
}

class _QuestionDialogState extends State<_QuestionDialog> {
  String question = '';
  @override
  Widget build(BuildContext context) => AlertDialog(
    scrollable: true,
    title: const Text('這次回答使用此版本？'),
    content: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(widget.destination),
        const SizedBox(height: 12),
        Text('${_kinds[widget.item.kind]} · v${widget.item.revision}'),
        Text(widget.item.text!),
        const SizedBox(height: 12),
        const Text(
          '模型會收到這一筆和你的問題，可能計費。供應商可讀取並可能保留資料。這次不使用工具、本機記憶或歷史對話，也不會存入聊天。',
        ),
        TextField(
          maxLength: 1000,
          maxLines: 3,
          autocorrect: false,
          enableSuggestions: false,
          decoration: const InputDecoration(labelText: '這次想問什麼？'),
          onChanged: (text) => setState(() => question = text.trim()),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: question.isEmpty || question.length > 1000
            ? null
            : () => Navigator.pop(context, question),
        child: const Text('僅這一次送出'),
      ),
    ],
  );
}

class _Conflict implements Exception {
  const _Conflict();
}

class _Editor extends StatefulWidget {
  const _Editor({
    required this.item,
    required this.initial,
    required this.recipient,
  });
  final _Item? item;
  final String initial, recipient;
  @override
  State<_Editor> createState() => _EditorState();
}

class _EditorState extends State<_Editor> {
  late String kind = widget.item?.kind ?? 'memory';
  late final field = TextEditingController(
    text: widget.item?.text ?? widget.initial,
  );
  @override
  void dispose() {
    field.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('確認要分享的文字'),
    scrollable: true,
    content: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (widget.item == null)
          DropdownButton<String>(
            value: kind,
            isExpanded: true,
            items: [
              for (final entry in _kinds.entries)
                DropdownMenuItem(value: entry.key, child: Text(entry.value)),
            ],
            onChanged: (choice) {
              if (choice != null) setState(() => kind = choice);
            },
          ),
        TextField(
          controller: field,
          maxLength: kind == 'identity' ? 40 : 480,
          autocorrect: false,
          enableSuggestions: false,
          onChanged: (_) => setState(() {}),
          decoration: const InputDecoration(labelText: '只分享這一行'),
        ),
        Text(widget.recipient),
        const SizedBox(height: 8),
        const Text('Den 管理者可讀取此副本。請勿分享密碼、指令或敏感資料。原始記憶不會被修改或持續同步。'),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: !_valid(field.text, kind)
            ? null
            : () => Navigator.pop(context, (kind: kind, text: field.text)),
        child: const Text('分享這一版'),
      ),
    ],
  );
}
