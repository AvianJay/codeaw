import 'package:flutter/material.dart';

import '../../data/memory_api.dart';
import '../../util/i18n.dart';
import '../common/adaptive.dart';
import '../common/widgets.dart';
import 'memory_widgets.dart';

/// What agents and other computers want to save, change or delete.
class MemoryReviewTab extends StatefulWidget {
  const MemoryReviewTab({super.key, required this.api});
  final MemoryApi api;

  @override
  State<MemoryReviewTab> createState() => _MemoryReviewTabState();
}

class _MemoryReviewTabState extends State<MemoryReviewTab> with AutomaticKeepAliveClientMixin {
  List<Json>? _items;
  Object? _error;
  late int _seen = widget.api.revision;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    widget.api.addListener(_changed);
    _load();
  }

  @override
  void dispose() {
    widget.api.removeListener(_changed);
    super.dispose();
  }

  void _changed() {
    if (_seen == widget.api.revision) return;
    _seen = widget.api.revision;
    _load();
  }

  Future<void> _load() async {
    try {
      final items = jsonList((await widget.api.call('proposals'))['proposals']);
      if (mounted) setState(() { _items = items; _error = null; });
    } catch (e) {
      if (mounted) setState(() => _error = e);
    }
  }

  Future<void> _answer(Json p, bool accept, [Json? edit]) async {
    await memoryGuard(context, () => widget.api.change('review', {'id': p['id'], 'accept': accept, 'edit': ?edit}));
    await _load();
  }

  Future<void> _edit(Json p) async {
    final input = (p['input'] as Map? ?? {}).cast<String, dynamic>();
    final body = TextEditingController(text: '${input['body'] ?? (p['current'] as Map?)?['body'] ?? ''}');
    final text = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(tr('修改後接受', 'Edit and accept')),
        content: SizedBox(width: 480, child: TextField(controller: body, autofocus: true, minLines: 4, maxLines: 12)),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('取消', 'Cancel'))),
          FilledButton(onPressed: () => Navigator.pop(ctx, body.text.trim()), child: Text(tr('接受', 'Accept'))),
        ],
      ),
    );
    if (text != null && text.isNotEmpty) await _answer(p, true, {'body': text});
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final items = _items;
    if (items == null) {
      return _error == null ? const Center(child: CircularProgressIndicator()) : MemoryNote(icon: Icons.cloud_off_rounded, title: tr('無法載入', 'Could not load'), text: memoryError(_error!), action: tr('重試', 'Try again'), onAction: _load);
    }
    if (items.isEmpty) {
      return MemoryNote(icon: Icons.task_alt_rounded, title: tr('沒有待審核的項目', 'Nothing to review'), text: tr('Agent 想刪除記憶、記下你的個人偏好，或把內容分享給所有專案時，會先來這裡問你。', 'Agents ask here before deleting a memory, noting something about you, or sharing with every project.'));
    }
    return RefreshIndicator(
      onRefresh: _load,
      child: ContentScrollFrame(
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 32),
        builder: (context, padding) => ListView.builder(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: padding,
          itemCount: items.length,
          itemBuilder: (_, i) => MemoryProposalCard(items[i], key: ValueKey(items[i]['id']), onAnswer: (accept) => _answer(items[i], accept), onEdit: () => _edit(items[i])),
        ),
      ),
    );
  }
}

class MemoryProposalCard extends StatelessWidget {
  const MemoryProposalCard(this.proposal, {super.key, required this.onAnswer, required this.onEdit});
  final Json proposal;
  final ValueChanged<bool> onAnswer;
  final VoidCallback onEdit;

  @override
  Widget build(BuildContext context) {
    final p = proposal, scheme = Theme.of(context).colorScheme;
    final author = (p['author'] as Map? ?? {}).cast<String, dynamic>();
    final input = (p['input'] as Map? ?? {}).cast<String, dynamic>();
    final current = (p['current'] as Map?)?.cast<String, dynamic>();
    final kind = '${p['kind']}', name = '${author['name'] ?? p['authorName'] ?? author['agent']}';
    final from = author['bridge'] != null;
    final headline = switch (kind) {
      'delete' => tr('$name 想刪除這則記憶', '$name wants to delete this memory'),
      'update' => tr('$name 想修改這則記憶', '$name wants to change this memory'),
      'share' => tr('$name 想擴大分享範圍', '$name wants to share this more widely'),
      'conflict' => tr('$name 根據舊版做了修改', '$name edited an older version'),
      _ => from ? tr('來自 $name 的分享', 'Shared by $name') : tr('$name 想記住這件事', '$name wants to remember this'),
    };
    final title = '${input['title'] ?? current?['title'] ?? ''}', body = input['body'] as String?, old = current?['body'] as String?;
    Widget text(String label, String value, {bool removed = false}) => Padding(
      padding: const EdgeInsets.only(top: 10),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(label, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: scheme.outline)),
        const SizedBox(height: 2),
        Text(value, maxLines: 12, overflow: TextOverflow.ellipsis, style: TextStyle(height: 1.5, color: removed ? scheme.onSurfaceVariant : null)),
      ]),
    );
    final scope = input['scope'] as String?;
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            from ? Icon(Icons.computer_rounded, size: 22, color: scheme.tertiary) : AgentAvatar(agentId: '${author['agent']}', size: 24, label: name),
            const SizedBox(width: 10),
            Expanded(child: Text(headline, style: const TextStyle(fontWeight: FontWeight.w600))),
            Text(memoryAgo(memoryTime(p['created'])), style: TextStyle(fontSize: 12, color: scheme.outline)),
          ]),
          if (title.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 10), child: Text(title, style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600))),
          if (kind == 'delete') text(tr('目前內容', 'Current text'), old ?? '')
          else if (old != null && body != null && old != body) ...[text(tr('目前內容', 'Current text'), old, removed: true), text(kind == 'conflict' ? tr('$name 的版本', "$name's version") : tr('改成', 'New text'), body)]
          else if (body != null && body != title) Padding(padding: const EdgeInsets.only(top: 6), child: Text(body, maxLines: 14, overflow: TextOverflow.ellipsis, style: const TextStyle(height: 1.5))),
          if ('${p['reason'] ?? ''}'.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: Text(tr('原因：${p['reason']}', 'Reason: ${p['reason']}'), style: TextStyle(fontSize: 13, color: scheme.onSurfaceVariant))),
          if (scope != null) Padding(padding: const EdgeInsets.only(top: 8), child: Align(alignment: Alignment.centerLeft, child: MemoryChip(scope == 'project' ? '${input['projectName'] ?? scopeLabel(scope)}' : scopeLabel(scope)))),
          const SizedBox(height: 6),
          OverflowBar(alignment: MainAxisAlignment.end, children: [
            TextButton(onPressed: () => onAnswer(false), child: Text(kind == 'delete' ? tr('保留', 'Keep') : kind == 'conflict' ? tr('維持目前內容', 'Keep current') : tr('拒絕', 'Reject'))),
            if (kind != 'delete') TextButton(onPressed: onEdit, child: Text(tr('修改', 'Edit'))),
            FilledButton.tonal(onPressed: () => onAnswer(true), child: Text(kind == 'delete' ? tr('刪除', 'Delete') : kind == 'conflict' ? tr('改用這個版本', 'Use this version') : tr('接受', 'Accept'))),
          ]),
        ]),
      ),
    );
  }
}

/// Pairs that say almost the same; merging keeps both histories.
Future<void> showMemoryDuplicates(BuildContext context, MemoryApi api) => showAdaptiveSheet<void>(context: context, builder: (_) => _Duplicates(api));

class _Duplicates extends StatefulWidget {
  const _Duplicates(this.api);
  final MemoryApi api;

  @override
  State<_Duplicates> createState() => _DuplicatesState();
}

class _DuplicatesState extends State<_Duplicates> {
  late Future<List<Json>> _pairs = _load();
  Future<List<Json>> _load() async => jsonList((await widget.api.call('duplicates'))['pairs']);

  Future<void> _merge(Json keep, Json drop) async {
    await memoryGuard(context, () => widget.api.change('merge', {'keep': keep['id'], 'drop': drop['id']}), done: tr('已合併，另一則移到封存', 'Merged; the other one is archived'));
    if (mounted) setState(() { _pairs = _load(); });
  }

  @override
  Widget build(BuildContext context) => SafeArea(
    child: FutureBuilder(
      future: _pairs,
      builder: (context, snap) {
        if (snap.hasError) return SizedBox(height: 220, child: MemoryNote(icon: Icons.cloud_off_rounded, title: memoryError(snap.error!)));
        final pairs = snap.data;
        if (pairs == null) return const SizedBox(height: 220, child: Center(child: CircularProgressIndicator()));
        if (pairs.isEmpty) return SizedBox(height: 240, child: MemoryNote(icon: Icons.task_alt_rounded, title: tr('沒有重複的記憶', 'No duplicates')));
        return ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
          children: [
            Text(tr('選擇要保留的那一則', 'Choose the one to keep'), style: Theme.of(context).textTheme.titleMedium),
            for (final pair in pairs)
              Card(
                margin: const EdgeInsets.only(top: 12),
                child: Column(children: [
                  for (final (keep, drop) in [(pair['a'], pair['b']), (pair['b'], pair['a'])])
                    ListTile(
                      title: Text('${keep['title']}'),
                      subtitle: Text('${keep['body']}\n${keep['agentName']} · ${memoryAgo(memoryTime(keep['updated']))}', maxLines: 5, overflow: TextOverflow.ellipsis),
                      isThreeLine: true,
                      trailing: TextButton(onPressed: () => _merge((keep as Map).cast(), (drop as Map).cast()), child: Text(tr('保留', 'Keep'))),
                    ),
                ]),
              ),
          ],
        );
      },
    ),
  );
}
