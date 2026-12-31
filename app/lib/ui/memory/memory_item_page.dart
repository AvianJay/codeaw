import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/memory_api.dart';
import '../../util/i18n.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/markdown.dart';
import '../common/widgets.dart';
import 'memory_editor.dart';
import 'memory_sheets.dart';
import 'memory_widgets.dart';

/// One memory or past chat in full, with where it came from and who used it.
class MemoryItemPage extends StatefulWidget {
  const MemoryItemPage({super.key, required this.id});
  final String id;

  @override
  State<MemoryItemPage> createState() => _MemoryItemPageState();
}

class _MemoryItemPageState extends State<MemoryItemPage> {
  MemoryApi? _api;
  Json? _item;
  Object? _error;
  List<Json> _history = const [], _access = const [];
  final _messages = <Json>[];
  int? _before, _after;
  bool _paging = false;

  String get _base => widget.id.replaceFirst(RegExp(r'#\d+$'), '');
  int? get _hit => int.tryParse(RegExp(r'#(\d+)$').firstMatch(widget.id)?.group(1) ?? '');

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final api = AppScope.of(context).memory;
    if (identical(api, _api)) return;
    _api = api;
    _load();
  }

  Future<void> _load() async {
    final api = _api;
    if (api == null) return;
    setState(() => _error = null);
    try {
      final item = await api.call('read', {'id': widget.id});
      if (!mounted) return;
      setState(() {
        _item = item;
        _messages
          ..clear()
          ..addAll(jsonList(item['messages']));
        _before = (item['before'] as num?)?.toInt();
        _after = (item['after'] as num?)?.toInt();
      });
      final remote = item['bridgeId'] != null;
      final (history, access) = await (
        item['kind'] == 'conversation' || remote ? Future.value(const <String, dynamic>{}) : api.call('read', {'id': _base, 'view': 'history'}).catchError((Object _) => <String, dynamic>{}),
        api.call('access', {'ref': _base, 'limit': 30}).catchError((Object _) => <String, dynamic>{}),
      ).wait;
      if (mounted) setState(() { _history = jsonList(history['history']); _access = jsonList(access['records']); });
    } catch (e) {
      if (mounted) setState(() => _error = e);
    }
  }

  Future<void> _more({required bool older}) async {
    if (_paging) return;
    setState(() => _paging = true);
    final page = await memoryGuard(context, () => _api!.call('read', {'id': _base, if (older) 'before': _before else 'after': _after, 'maxTokens': 8000}));
    if (!mounted) return;
    setState(() {
      _paging = false;
      if (page == null) return;
      final found = jsonList(page['messages']);
      if (older) {
        _messages.insertAll(0, found);
        _before = (page['before'] as num?)?.toInt();
      } else {
        _messages.addAll(found);
        _after = (page['after'] as num?)?.toInt();
      }
    });
  }

  Future<void> _change(String method, Json params, String done) async {
    if (await memoryGuard(context, () => _api!.change(method, params), done: done) != null) await _load();
  }

  Future<void> _edit() async {
    if (await showMemoryEditor(context, _api!, entry: _item) != null) await _load();
  }

  Future<void> _saveCopy() async {
    final i = _item!;
    final saved = await showMemoryEditor(context, _api!, title: '${i['title']}', body: '${i['content']}', project: i['projectKey'] as String?, projectName: i['project'] as String?, sources: [_base]);
    if (saved != null && mounted) context.push(memoryItemRoute('${saved['id']}'));
  }

  Future<void> _share() async {
    final api = _api!;
    final target = await showAdaptiveSheet<String>(
      context: context,
      builder: (ctx) => SafeArea(
        child: ListView(shrinkWrap: true, children: [
          ListTile(title: Text(tr('分享到其他電腦', 'Share with another computer'), style: Theme.of(ctx).textTheme.titleMedium), subtitle: Text(tr('對方會先審核，除非那台電腦設定為直接接受。', 'It is reviewed there first, unless that computer accepts directly.'))),
          for (final b in api.bridges)
            ListTile(leading: const Icon(Icons.computer_rounded), title: Text('${b['name']}'), enabled: b['online'] == true && b['memory'] == true,
              subtitle: Text(b['online'] != true ? tr('離線', 'Offline') : b['memory'] != true ? tr('那台電腦沒有開放記憶分享', 'That computer does not share memories') : tr('已連線', 'Online')), onTap: () => Navigator.pop(ctx, '${b['bridgeId']}')),
          if (api.bridges.isEmpty) ListTile(title: Text(tr('還沒有連結其他電腦。可在「設定 › Subbridge」加入。', 'No linked computers. Add one under Settings › Subbridge.'))),
        ]),
      ),
    );
    if (target == null || !mounted) return;
    final r = await memoryGuard(context, () => api.change('share', {'id': _base, 'bridgeId': target}));
    if (r != null && mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text((r['shared'] as List? ?? const []).join('\n'))));
  }

  Future<void> _togglePrivate(String sessionId, bool on) async {
    final sessions = {...(_api!.policy['privateSessions'] as List? ?? const []).cast<String>()};
    on ? sessions.add(sessionId) : sessions.remove(sessionId);
    await memoryGuard(context, () => _api!.savePolicy({'privateSessions': [...sessions]}), done: on ? tr('其他 Agent 再也看不到這個對話', 'Other agents no longer see this chat') : tr('已恢復分享', 'Shared again'));
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final item = _item, api = _api;
    final kind = item?['kind'];
    final shared = kind == 'memory', conversation = kind == 'conversation', remote = item?['bridgeId'] != null, copy = item?['copyOf'] != null;
    final status = item?['status'];
    final sessionId = item?['sessionId'] as String? ?? (remote && conversation ? '${item!['id']}'.replaceFirst(RegExp(r'^b_[0-9a-f]{32}/conv:'), '') : null);
    final private = sessionId != null && (api?.policy['privateSessions'] as List? ?? const []).contains(sessionId);
    return Scaffold(
      appBar: AppBar(
        title: Text(conversation ? tr('過去的對話', 'Past chat') : shared ? tr('共享記憶', 'Shared memory') : tr('Agent 的記憶', "Agent's memory")),
        actions: [
          if (item != null && shared && !remote && !copy && status == 'active') IconButton(tooltip: tr('編輯', 'Edit'), icon: const Icon(Icons.edit_outlined), onPressed: _edit),
          if (item != null)
            PopupMenuButton<VoidCallback>(
              onSelected: (run) => run(),
              itemBuilder: (_) => [
                PopupMenuItem(value: () async {
                  await Clipboard.setData(ClipboardData(text: conversation ? _messages.map((m) => '${m['role']}: ${m['text']}').join('\n\n') : '${item['content']}'));
                  if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('已複製', 'Copied'))));
                }, child: Text(tr('複製內容', 'Copy text'))),
                if (shared && !remote && !copy) ...[
                  if (status == 'active') ...[
                    PopupMenuItem(value: () => _change('write', {'id': _base, 'expectedRevision': item['revision'], 'pinned': item['pinned'] != true}, item['pinned'] == true ? tr('已取消釘選', 'Unpinned') : tr('已釘選', 'Pinned')), child: Text(item['pinned'] == true ? tr('取消釘選', 'Unpin') : tr('釘選', 'Pin'))),
                    PopupMenuItem(value: _share, child: Text(tr('分享到其他電腦', 'Share with another computer'))),
                    PopupMenuItem(value: () => _change('status_change', {'id': _base, 'status': 'archived'}, tr('已封存', 'Archived')), child: Text(tr('封存', 'Archive'))),
                    PopupMenuItem(value: () => _change('status_change', {'id': _base, 'status': 'deleted'}, tr('已移到垃圾桶', 'Moved to the trash')), child: Text(tr('刪除', 'Delete'))),
                  ] else ...[
                    PopupMenuItem(value: () => _change('status_change', {'id': _base, 'status': 'active'}, tr('已還原', 'Restored')), child: Text(tr('還原', 'Restore'))),
                    if (status == 'deleted' && api!.canManage)
                      PopupMenuItem(value: () async {
                        if (!await memoryConfirm(context, title: tr('永久刪除？', 'Delete for good?'), text: tr('所有版本都會移除，無法復原。', 'All versions are removed. This cannot be undone.'), action: tr('永久刪除', 'Delete'), danger: true) || !context.mounted) return;
                        if (await memoryGuard(context, () => api.change('purge', {'id': _base})) != null && context.mounted) context.pop();
                      }, child: Text(tr('永久刪除', 'Delete for good'))),
                  ],
                ],
                if (conversation && !remote && api!.canManage)
                  PopupMenuItem(value: () => _togglePrivate(sessionId!, !private), child: Text(private ? tr('恢復分享給其他 Agent', 'Share with other agents again') : tr('不讓其他 Agent 看到', 'Hide from other agents'))),
              ],
            ),
        ],
      ),
      body: Column(children: [
        const ConnectionBanner(),
        Expanded(
          child: item == null
              ? _error == null
                    ? const Center(child: CircularProgressIndicator())
                    : MemoryNote(icon: Icons.cloud_off_rounded, title: tr('無法開啟', 'Could not open this'), text: memoryError(_error!), action: tr('重試', 'Try again'), onAction: _load)
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ContentScrollFrame(
                    padding: const EdgeInsets.fromLTRB(20, 12, 20, 40),
                    builder: (context, padding) => ListView(
                      physics: const AlwaysScrollableScrollPhysics(),
                      padding: padding,
                      children: [
                        _Head(item: item, private: private),
                        if (conversation) ..._conversation(item, sessionId, remote) else ...[
                          SelectionArea(child: Markdown('${item['content'] ?? ''}', style: Theme.of(context).textTheme.bodyLarge?.copyWith(fontSize: 15, height: 1.6))),
                          if (item['truncated'] == true) Text(tr('內容過長，只顯示前面的部分。', 'Long text; only the beginning is shown.'), style: TextStyle(color: Theme.of(context).colorScheme.outline)),
                          const SizedBox(height: 16),
                          Wrap(spacing: 8, runSpacing: 8, children: [
                            if (kind == 'native_memory') FilledButton.tonalIcon(onPressed: _saveCopy, icon: const Icon(Icons.library_add_outlined), label: Text(tr('存成共享記憶', 'Save as shared memory'))),
                            if (item['conversation'] != null) OutlinedButton.icon(onPressed: () => context.push(memoryItemRoute('${item['conversation']}')), icon: const Icon(Icons.forum_outlined), label: Text(tr('來源對話', 'Source chat'))),
                            for (final source in (item['sources'] as List? ?? const []).where((s) => '$s'.contains(RegExp(r'(conv:|mem_|nat:)'))))
                              OutlinedButton.icon(onPressed: () => context.push(memoryItemRoute('$source')), icon: const Icon(Icons.link_rounded), label: Text('$source'.contains('conv:') ? tr('來源對話', 'Source chat') : tr('來源記憶', 'Source memory'))),
                          ]),
                        ],
                        _Facts(item: item),
                        if (_history.length > 1) _History(
                          items: _history,
                          onRevert: shared && !remote && !copy ? (revision) => _change('revert', {'id': _base, 'revision': revision}, tr('已還原到第 $revision 版', 'Restored version $revision')) : null,
                        ),
                        _Access(_access),
                      ],
                    ),
                  ),
                ),
        ),
      ]),
    );
  }

  List<Widget> _conversation(Json item, String? sessionId, bool remote) {
    final scheme = Theme.of(context).colorScheme;
    final summary = item['summary'];
    return [
      Wrap(spacing: 8, runSpacing: 8, children: [
        if (sessionId != null) FilledButton.tonalIcon(onPressed: () => openMemoryChat(context, sessionId: sessionId, cwd: '${item['cwd'] ?? ''}', bridgeId: item['bridgeId'] as String?), icon: const Icon(Icons.open_in_new_rounded), label: Text(tr('開啟原對話', 'Open the chat'))),
        OutlinedButton.icon(onPressed: () => showMemoryHandoff(context, ref: _base, title: '${item['title']}', cwd: '${item['cwd'] ?? ''}'), icon: const Icon(Icons.redo_rounded), label: Text(tr('交給其他 Agent 接手', 'Hand over'))),
      ]),
      if (summary is Map) _Summary(summary.cast()),
      if (summary is String) Padding(padding: const EdgeInsets.only(top: 16), child: Text(tr('只分享摘要，而這個對話還沒有摘要。', 'Only summaries are shared, and this chat has none yet.'))),
      const SizedBox(height: 16),
      if (_before != null) Center(child: TextButton.icon(onPressed: _paging ? null : () => _more(older: true), icon: const Icon(Icons.expand_less_rounded), label: Text(tr('較早的訊息', 'Earlier messages')))),
      for (final m in _messages)
        m['role'] == 'tool'
            ? Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Icon(Icons.build_outlined, size: 14, color: scheme.outline),
                  const SizedBox(width: 8),
                  Expanded(child: Text('${m['text']}', maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: scheme.outline))),
                ]),
              )
            : Container(
                margin: const EdgeInsets.symmetric(vertical: 5),
                padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                decoration: BoxDecoration(
                  color: m['role'] == 'user' ? scheme.userBubble : scheme.surfaceContainerLow,
                  borderRadius: BorderRadius.circular(CodeawRadii.md),
                  border: m['seq'] == _hit ? Border.all(color: scheme.primary, width: 1.5) : null,
                ),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    Expanded(child: Text(switch (m['role']) { 'user' => tr('你', 'You'), 'summary' => tr('先前內容的摘要', 'Summary of earlier messages'), _ => '${item['agentName'] ?? item['agent']}' }, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: scheme.onSurfaceVariant))),
                    if (!remote)
                      InkResponse(
                        radius: 18,
                        onTap: () => showMemoryEditor(context, _api!, title: '', body: '${m['text']}', project: item['projectKey'] as String?, projectName: item['project'] as String?, sources: ['$_base#${m['seq']}']),
                        child: Tooltip(message: tr('存成記憶', 'Save as memory'), child: Icon(Icons.bookmark_add_outlined, size: 18, color: scheme.outline)),
                      ),
                  ]),
                  const SizedBox(height: 4),
                  SelectionArea(child: m['role'] == 'user' ? Text('${m['text']}', style: const TextStyle(height: 1.5)) : Markdown('${m['text']}')),
                ]),
              ),
      if (_after != null) Center(child: TextButton.icon(onPressed: _paging ? null : () => _more(older: false), icon: const Icon(Icons.expand_more_rounded), label: Text(tr('較新的訊息', 'Later messages')))),
    ];
  }
}

class _Head extends StatelessWidget {
  const _Head({required this.item, required this.private});
  final Json item;
  final bool private;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final project = '${item['project'] ?? ''}', type = '${item['type'] ?? ''}', scope = '${item['scope'] ?? ''}';
    final agent = '${item['agent'] ?? ''}';
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SelectableText('${item['title'] ?? ''}', style: Theme.of(context).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w600, height: 1.35)),
        const SizedBox(height: 10),
        Wrap(spacing: 6, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
          if (agent.isNotEmpty && agent != 'user') AgentAvatar(agentId: agent, size: 20, label: '${item['agentName']}'),
          Text([agent == 'user' ? tr('你新增的', 'Added by you') : '${item['agentName'] ?? agent}', memoryAgo(memoryTime(item['updated']))].join(' · '), style: TextStyle(fontSize: 13, color: scheme.onSurfaceVariant)),
          if (item['pinned'] == true) MemoryChip(tr('釘選', 'Pinned'), icon: Icons.push_pin_outlined, color: scheme.primary),
          if (project.isNotEmpty) MemoryChip(project, icon: Icons.folder_outlined) else if (scope.isNotEmpty) MemoryChip(scopeLabel(scope)),
          if (type.isNotEmpty && type != 'fact') MemoryChip(typeLabel(type)),
          if (item['branch'] != null) MemoryChip('${item['branch']}', icon: Icons.call_split_rounded),
          if (item['bridge'] != null) MemoryChip('${item['bridge']}', icon: Icons.computer_rounded, color: scheme.tertiary),
          if (item['copyOf'] is Map) MemoryChip(tr('來自 ${item['copyOf']['bridge']} 的副本', 'Copy from ${item['copyOf']['bridge']}'), icon: Icons.offline_pin_outlined, color: scheme.tertiary),
          if (item['archived'] == true || item['status'] == 'archived') MemoryChip(tr('已封存', 'Archived'), icon: Icons.archive_outlined),
          if (item['status'] == 'deleted') MemoryChip(tr('在垃圾桶', 'In the trash'), icon: Icons.delete_outline_rounded, color: scheme.error),
          if (item['readOnly'] == true) MemoryChip(tr('唯讀', 'Read-only'), icon: Icons.lock_outline_rounded),
          if (item['form'] == 'summary') MemoryChip(tr('自動摘要', 'Auto summary')),
          if (item['confidence'] == 'low') MemoryChip(tr('未經確認', 'Unconfirmed'), color: scheme.warning),
          if (private) MemoryChip(tr('不讓其他 Agent 看到', 'Hidden from other agents'), icon: Icons.visibility_off_outlined),
        ]),
      ]),
    );
  }
}

/// A handoff's notes in reading order.
class _Summary extends StatelessWidget {
  const _Summary(this.body);
  final Json body;

  @override
  Widget build(BuildContext context) {
    final rows = [
      (tr('目標', 'Goal'), body['goal']), (tr('進度', 'Status'), body['status']), (tr('決策', 'Decisions'), body['decisions']), (tr('試過但失敗', 'Tried without success'), body['failed']),
      (tr('下一步', 'Next steps'), body['next']), (tr('分支', 'Branch'), body['branch']), ('Pull request', body['prs']), ('Commit', body['commits']), (tr('檔案', 'Files'), body['files']),
    ];
    return Card(
      margin: const EdgeInsets.only(top: 16),
      child: ExpansionTile(
        shape: const Border(),
        leading: const Icon(Icons.assignment_outlined),
        title: Text(tr('交接資料', 'Handoff notes')),
        subtitle: Text(body['by'] == 'agent' ? tr('由 Agent 整理', 'Written by the agent') : tr('從對話自動整理', 'Collected from the chat')),
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
        expandedCrossAxisAlignment: CrossAxisAlignment.start,
        children: [
          for (final (label, value) in rows)
            if (value != null && '$value'.isNotEmpty && (value is! List || value.isNotEmpty)) ...[
              Padding(padding: const EdgeInsets.only(top: 8, bottom: 2), child: Text(label, style: Theme.of(context).textTheme.labelLarge)),
              SelectableText(value is List ? value.take(20).map((v) => '• $v').join('\n') : '$value', style: const TextStyle(height: 1.5)),
            ],
        ],
      ),
    );
  }
}

class _Facts extends StatelessWidget {
  const _Facts({required this.item});
  final Json item;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    String at(Object? t) => memoryTime(t)?.toString().substring(0, 16) ?? '';
    final tags = (item['tags'] as List? ?? const []).join(', ');
    final rows = [
      (tr('建立', 'Created'), at(item['created'])), (tr('更新', 'Updated'), at(item['updated'])), (tr('到期', 'Expires'), at(item['expires'])),
      (tr('最後修改者', 'Last changed by'), '${item['authorName'] ?? ''}'), (tr('標籤', 'Tags'), tags), (tr('檔案', 'File'), '${item['file'] ?? ''}'), (tr('資料夾', 'Folder'), '${item['cwd'] ?? ''}'),
    ];
    return Padding(
      padding: const EdgeInsets.only(top: 24),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        for (final (label, value) in rows)
          if (value.isNotEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                SizedBox(width: 96, child: Text(label, style: TextStyle(fontSize: 13, color: scheme.outline))),
                Expanded(child: SelectableText(value, style: const TextStyle(fontSize: 13))),
              ]),
            ),
      ]),
    );
  }
}

class _History extends StatelessWidget {
  const _History({required this.items, this.onRevert});
  final List<Json> items;
  final ValueChanged<int>? onRevert;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 20),
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Text(tr('版本紀錄', 'Versions'), style: Theme.of(context).textTheme.titleSmall),
      for (final (i, h) in items.indexed)
        ExpansionTile(
          tilePadding: EdgeInsets.zero,
          shape: const Border(),
          title: Text(tr('第 ${h['revision']} 版', 'Version ${h['revision']}') + (i == 0 ? tr('（目前）', ' (current)') : '')),
          subtitle: Text([if (h['by'] != null) '${h['by']}', memoryAgo(memoryTime(h['at']))].join(' · ')),
          expandedCrossAxisAlignment: CrossAxisAlignment.start,
          childrenPadding: const EdgeInsets.only(bottom: 12),
          children: [
            SelectableText('${h['content']}', style: const TextStyle(height: 1.5)),
            if (i > 0 && onRevert != null) TextButton.icon(onPressed: () => onRevert!((h['revision'] as num).toInt()), icon: const Icon(Icons.restore_rounded), label: Text(tr('還原這一版', 'Restore this version'))),
          ],
        ),
    ]),
  );
}

class _Access extends StatelessWidget {
  const _Access(this.records);
  final List<Json> records;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 20),
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Text(tr('誰用過', 'Who used it'), style: Theme.of(context).textTheme.titleSmall),
      if (records.isEmpty) Padding(padding: const EdgeInsets.only(top: 6), child: Text(tr('還沒有 Agent 讀過', 'No agent has read it yet'), style: TextStyle(color: Theme.of(context).colorScheme.outline))),
      for (final r in records) MemoryAccessTile(r),
    ]),
  );
}

class MemoryAccessTile extends StatelessWidget {
  const MemoryAccessTile(this.record, {super.key, this.showTitle = false});
  final Json record;
  final bool showTitle;

  static String action(String a) => switch (a) {
    'search' => tr('在搜尋結果看到', 'saw it in a search'),
    'read' => tr('讀取內容', 'read it'),
    'recall' => tr('自動帶入對話', 'was given it automatically'),
    'handoff' => tr('讀取交接資料', 'read the handoff'),
    'write' => tr('寫入', 'wrote it'),
    'sync' => tr('同步副本', 'copied it'),
    'denied' => tr('要求存取，被拒絕', 'was refused'),
    _ => a,
  };

  @override
  Widget build(BuildContext context) {
    final r = record, session = r['session'] as String?;
    final bridge = r['bridge'] as String?;
    final api = AppScope.of(context).memory;
    final computer = bridge == null ? null : api?.bridges.where((b) => b['bridgeId'] == bridge).firstOrNull?['name'] ?? tr('其他電腦', 'another computer');
    final title = '${r['title'] ?? ''}';
    return ListTile(
      contentPadding: EdgeInsets.zero,
      dense: true,
      leading: AgentAvatar(agentId: '${r['agent']}', size: 24, label: '${r['agentName']}'),
      title: Text('${r['agentName']}${computer == null ? '' : ' ($computer)'} ${action('${r['action']}')}'),
      subtitle: Text([if (showTitle && title.isNotEmpty) title, memoryAgo(memoryTime(r['at']))].join(' · '), maxLines: 2, overflow: TextOverflow.ellipsis),
      trailing: session == null || bridge != null ? null : IconButton(tooltip: tr('開啟對話', 'Open the chat'), icon: const Icon(Icons.forum_outlined, size: 18), onPressed: () => openMemoryChat(context, sessionId: session)),
      onTap: showTitle && r['action'] != 'denied' && '${r['ref'] ?? ''}'.isNotEmpty ? () => context.push(memoryItemRoute('${r['ref']}')) : null,
    );
  }
}
