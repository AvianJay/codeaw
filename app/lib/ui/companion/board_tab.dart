import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../../main.dart' show sessionRoute;
import '../common/error_text.dart';

typedef _Json = Map<String, dynamic>;
List<_Json> _rows(dynamic list) =>
    (list as List? ?? const []).whereType<_Json>().toList();

const _ticketStatuses = <String, String>{
  'up_next': '待辦',
  'working': '進行中',
  'in_review': '審查中',
  'complete': '已完成',
  'canceled': '已取消',
};

const _urgencyLabels = <String, String>{
  'blocking': '阻塞',
  'important': '重要',
  'low': '一般',
};

const _runStatuses = <String, String>{
  'running': '執行中',
  'completed': '已完成',
  'failed': '失敗',
  'cancelled': '已取消',
};

/// Orchestrator Board: tickets, decision inbox and tracked sub-agent runs.
class OrchestratorBoardTab extends StatefulWidget {
  const OrchestratorBoardTab({super.key, required this.api});
  final CompanionApi api;

  @override
  State<OrchestratorBoardTab> createState() => _OrchestratorBoardTabState();
}

class _OrchestratorBoardTabState extends State<OrchestratorBoardTab> {
  late Future<_Json> _load = widget.api.orchestrator();
  bool _busy = false;
  Timer? _poll;

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  void _refresh() {
    _poll?.cancel();
    setState(() {
      _load = widget.api.orchestrator();
    });
  }

  Future<void> _act(Future<void> Function() run) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await run();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(errorText('$e'))));
      }
    } finally {
      if (mounted) {
        _busy = false;
        _refresh();
      }
    }
  }

  Future<void> _editTicket([_Json? existing]) async {
    final titleCtrl =
        TextEditingController(text: existing?['title'] as String? ?? '');
    final descCtrl =
        TextEditingController(text: existing?['description'] as String? ?? '');
    final noteCtrl =
        TextEditingController(text: existing?['statusUpdate'] as String? ?? '');
    final prCtrl =
        TextEditingController(text: existing?['prUrl'] as String? ?? '');
    String status = existing?['status'] as String? ?? 'up_next';
    int priority = (existing?['priority'] as num?)?.toInt() ?? 2;

    final result = await showDialog<_Json>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) => AlertDialog(
          title: Text(existing == null ? '新增工單' : '編輯 ${existing['id']}'),
          content: SingleChildScrollView(
            child: SizedBox(
              width: 440,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  TextField(
                    controller: titleCtrl,
                    decoration: const InputDecoration(labelText: '標題'),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: descCtrl,
                    minLines: 2,
                    maxLines: 5,
                    decoration: const InputDecoration(labelText: '需求說明'),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: DropdownButtonFormField<String>(
                          initialValue: status,
                          decoration: const InputDecoration(labelText: '狀態'),
                          items: [
                            for (final e in _ticketStatuses.entries)
                              DropdownMenuItem(
                                value: e.key,
                                child: Text(e.value),
                              ),
                          ],
                          onChanged: (v) =>
                              setLocal(() => status = v ?? status),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: DropdownButtonFormField<int>(
                          initialValue: priority,
                          decoration: const InputDecoration(labelText: '優先級'),
                          items: [
                            for (var p = 0; p <= 4; p++)
                              DropdownMenuItem(value: p, child: Text('P$p')),
                          ],
                          onChanged: (v) =>
                              setLocal(() => priority = v ?? priority),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: noteCtrl,
                    decoration: const InputDecoration(labelText: '最新進度備註（選填）'),
                  ),
                  const SizedBox(height: 8),
                  TextField(
                    controller: prCtrl,
                    decoration: const InputDecoration(
                      labelText: 'PR 網址（選填）',
                      hintText: 'https://github.com/...',
                    ),
                  ),
                ],
              ),
            ),
          ),
          actions: [
            if (existing != null)
              TextButton(
                onPressed: () => Navigator.pop(ctx, {'_delete': true}),
                child: const Text('刪除'),
              ),
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () {
                if (titleCtrl.text.trim().isEmpty) return;
                Navigator.pop(ctx, <String, dynamic>{
                  if (existing != null) 'id': existing['id'],
                  'title': titleCtrl.text.trim(),
                  'description': descCtrl.text.trim(),
                  'status': status,
                  'priority': priority,
                  if (noteCtrl.text.trim().isNotEmpty)
                    'statusUpdate': noteCtrl.text.trim(),
                  if (prCtrl.text.trim().isNotEmpty)
                    'prUrl': prCtrl.text.trim(),
                });
              },
              child: const Text('儲存'),
            ),
          ],
        ),
      ),
    );
    for (final c in [titleCtrl, descCtrl, noteCtrl, prCtrl]) {
      c.dispose();
    }
    if (!mounted || result == null) return;
    if (result['_delete'] == true && existing != null) {
      await _act(() => widget.api.deleteTicket(existing['id'] as String));
    } else {
      await _act(() => widget.api.upsertTicket(result));
    }
  }

  Future<void> _resolveInbox(_Json item, [String? preset]) async {
    String? resolution = preset;
    if (resolution == null) {
      final ctrl = TextEditingController();
      resolution = await showDialog<String>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text('處理 ${item['id']}'),
          content: TextField(
            controller: ctrl,
            autofocus: true,
            minLines: 2,
            maxLines: 5,
            decoration: const InputDecoration(hintText: '輸入你的決定或回覆…'),
          ),
          actions: [
            TextButton(
                onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
            FilledButton(
              onPressed: () {
                if (ctrl.text.trim().isNotEmpty) {
                  Navigator.pop(ctx, ctrl.text.trim());
                }
              },
              child: const Text('送出解決'),
            ),
          ],
        ),
      );
      ctrl.dispose();
    }
    if (!mounted || resolution == null || resolution.isEmpty) return;
    await _act(() =>
        widget.api.resolveOrchestratorInbox(item['id'] as String, resolution!));
  }

  Future<void> _openOrchestratorSession({String? ticketId, String? cwd, String? title}) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final created = await widget.api.createOrchestratorSession(
        ticketId: ticketId,
        cwd: cwd,
        projectless: cwd == null || cwd.isEmpty,
        title: title,
      );
      if (!mounted) return;
      final state = AppScope.read(context);
      unawaited(state.sessions?.refresh());
      final route = created.cwd.isNotEmpty
          ? '${sessionRoute(created.sessionId)}&cwd=${Uri.encodeQueryComponent(created.cwd)}'
          : sessionRoute(created.sessionId);
      context.push(route);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(errorText('$e'))));
      }
    } finally {
      if (mounted) {
        setState(() => _busy = false);
        _refresh();
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      floatingActionButton: FloatingActionButton.small(
        tooltip: '新增工單',
        onPressed: _busy ? null : () => _editTicket(),
        child: const Icon(Icons.add_task_rounded),
      ),
      body: FutureBuilder<_Json>(
        future: _load,
        builder: (context, snap) {
          if (snap.hasError) {
            return Center(
              child: TextButton(
                onPressed: _refresh,
                child: Text('無法載入看板：${errorText('${snap.error}')} · 重試'),
              ),
            );
          }
          final data = snap.data;
          if (data == null) {
            return const Center(child: CircularProgressIndicator());
          }
          final enabled = data['enabled'] == true;
          final tickets = _rows(data['tickets']);
          final inbox = _rows(data['inbox']);
          final runs = _rows(data['runs']).reversed.toList();

          final openInbox = inbox.where((i) => i['status'] != 'done').toList();
          final activeTickets = tickets
              .where((t) =>
                  t['status'] != 'complete' && t['status'] != 'canceled')
              .toList()
            ..sort((a, b) => ((a['priority'] as num?) ?? 2)
                .compareTo((b['priority'] as num?) ?? 2));
          final doneTickets = tickets
              .where((t) =>
                  t['status'] == 'complete' || t['status'] == 'canceled')
              .toList();

          if (snap.connectionState == ConnectionState.done &&
              runs.any((r) => r['status'] == 'running') &&
              _poll?.isActive != true) {
            _poll = Timer(const Duration(seconds: 4), _refresh);
          }

          return RefreshIndicator(
            onRefresh: () async {
              _refresh();
              await _load;
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 88),
              children: [
                if (!enabled)
                  Card.outlined(
                    child: ListTile(
                      leading: const Icon(Icons.info_outline_rounded),
                      title: const Text('Orchestrator 模式目前關閉'),
                      subtitle: const Text('到「設定」開啟後，夥伴會自動維護這裡的工單、收件匣與協作者執行紀錄。'),
                    ),
                  )
                else
                  Card.outlined(
                    margin: const EdgeInsets.only(bottom: 8),
                    child: ListTile(
                      leading: Icon(Icons.hub_rounded, color: scheme.primary),
                      title: const Text('獨立 Orchestrator 工作階段'),
                      subtitle: const Text('開啟獨立於日常聊天的 Orchestrator 對話，可專注控管工單與派工（也能自我派出子 Orchestrator）'),
                      trailing: FilledButton.tonalIcon(
                        onPressed: _busy ? null : () => _openOrchestratorSession(),
                        icon: const Icon(Icons.add_comment_outlined, size: 17),
                        label: const Text('新對話'),
                      ),
                    ),
                  ),
                if (openInbox.isNotEmpty) ...[
                  _sectionHeader(context, '待決定事項 (${openInbox.length})'),
                  for (final item in openInbox) _inboxCard(context, item),
                ],
                _sectionHeader(context, '進行中工單 (${activeTickets.length})'),
                if (activeTickets.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 16),
                    child: Text(
                      '目前沒有進行中的工單。點右下角新增，或在聊天中交代夥伴建立任務。',
                      textAlign: TextAlign.center,
                      style: TextStyle(color: scheme.outline),
                    ),
                  ),
                for (final t in activeTickets) _ticketCard(context, t),
                if (runs.isNotEmpty) ...[
                  _sectionHeader(context, '協作者執行紀錄 (${runs.length})'),
                  for (final r in runs.take(20)) _runTile(context, r),
                ],
                if (doneTickets.isNotEmpty)
                  ExpansionTile(
                    title: Text('已完成／已取消工單 (${doneTickets.length})'),
                    children: [
                      for (final t in doneTickets) _ticketCard(context, t),
                    ],
                  ),
              ],
            ),
          );
        },
      ),
    );
  }

  Widget _sectionHeader(BuildContext context, String title) => Padding(
        padding: const EdgeInsets.fromLTRB(4, 14, 4, 6),
        child: Text(
          title,
          style: TextStyle(
            fontWeight: FontWeight.w600,
            color: Theme.of(context).colorScheme.primary,
          ),
        ),
      );

  Widget _inboxCard(BuildContext context, _Json item) {
    final scheme = Theme.of(context).colorScheme;
    final urgency = item['urgency'] as String? ?? 'low';
    final options =
        ((item['options'] as List?) ?? const []).whereType<String>().toList();
    final recommended = item['recommended'] as String?;
    return Card.outlined(
      margin: const EdgeInsets.only(bottom: 8),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Badge(
                  backgroundColor: urgency == 'blocking'
                      ? scheme.error
                      : scheme.primaryContainer,
                  textColor: urgency == 'blocking'
                      ? scheme.onError
                      : scheme.onPrimaryContainer,
                  label: Text(_urgencyLabels[urgency] ?? urgency),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '${item['id']} · ${item['title']}',
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                ),
              ],
            ),
            if ((item['summary'] as String?)?.isNotEmpty == true) ...[
              const SizedBox(height: 6),
              Text('${item['summary']}'),
            ],
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 6,
              children: [
                for (final opt in options)
                  opt == recommended
                      ? FilledButton.tonal(
                          onPressed:
                              _busy ? null : () => _resolveInbox(item, opt),
                          child: Text('$opt（建議）'),
                        )
                      : OutlinedButton(
                          onPressed:
                              _busy ? null : () => _resolveInbox(item, opt),
                          child: Text(opt),
                        ),
                TextButton(
                  onPressed: _busy ? null : () => _resolveInbox(item),
                  child: const Text('自訂回覆'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _ticketCard(BuildContext context, _Json t) {
    final scheme = Theme.of(context).colorScheme;
    final status = t['status'] as String? ?? 'up_next';
    final prUrl = t['prUrl'] as String?;
    final sessionId = t['sessionId'] as String?;
    final update = t['statusUpdate'] as String?;
    return Card.outlined(
      margin: const EdgeInsets.only(bottom: 8),
      child: ListTile(
        onTap: () => _editTicket(t),
        title: Text('${t['id']} · P${t['priority'] ?? 2} · ${t['title']}'),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '${_ticketStatuses[status] ?? status}${update != null && update.isNotEmpty ? ' · $update' : ''}',
              style: TextStyle(color: scheme.onSurfaceVariant),
            ),
            if (prUrl != null || sessionId != null || status != 'complete')
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Wrap(
                  spacing: 8,
                  children: [
                    if (sessionId != null)
                      ActionChip(
                        visualDensity: VisualDensity.compact,
                        avatar: const Icon(Icons.forum_outlined, size: 15),
                        label: const Text('開啟對話', style: TextStyle(fontSize: 12)),
                        onPressed: () => context.push(sessionRoute(sessionId)),
                      )
                    else if (status != 'complete' && status != 'canceled')
                      ActionChip(
                        visualDensity: VisualDensity.compact,
                        avatar: const Icon(Icons.hub_outlined, size: 15),
                        label: const Text('開 Orchestrator 處理', style: TextStyle(fontSize: 12)),
                        onPressed: _busy
                            ? null
                            : () => _openOrchestratorSession(
                                  ticketId: t['id'] as String?,
                                  cwd: t['folder'] as String?,
                                ),
                      ),
                    if (prUrl != null)
                      ActionChip(
                        visualDensity: VisualDensity.compact,
                        avatar: const Icon(Icons.open_in_new_rounded, size: 15),
                        label: const Text('開啟 PR', style: TextStyle(fontSize: 12)),
                        onPressed: () {
                          final uri = Uri.tryParse(prUrl);
                          if (uri != null) unawaited(launchUrl(uri));
                        },
                      ),
                  ],
                ),
              ),
          ],
        ),
        trailing: const Icon(Icons.edit_outlined, size: 18),
      ),
    );
  }

  Widget _runTile(BuildContext context, _Json r) {
    final scheme = Theme.of(context).colorScheme;
    final status = r['status'] as String? ?? 'running';
    final sessionId = r['sessionId'] as String?;
    final canOpen =
        sessionId != null && !sessionId.startsWith('native:') && sessionId.contains(':');
    return ListTile(
      dense: true,
      leading: Icon(
        switch (status) {
          'running' => Icons.sync_rounded,
          'completed' => Icons.check_circle_outline_rounded,
          'failed' => Icons.error_outline_rounded,
          _ => Icons.cancel_outlined,
        },
        color: status == 'failed'
            ? scheme.error
            : status == 'running'
                ? scheme.primary
                : null,
      ),
      title: Text(
        '${r['agentId']} · ${_runStatuses[status] ?? status}${r['ticketId'] != null ? ' · ${r['ticketId']}' : ''}',
      ),
      subtitle: Text(
        (r['summary'] as String?)?.isNotEmpty == true
            ? '${r['summary']}'
            : '${r['prompt'] ?? ''}',
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
      ),
      trailing: status == 'running'
          ? TextButton(
              onPressed: _busy
                  ? null
                  : () => _act(
                      () => widget.api.cancelOrchestratorRun(r['runId'] as String)),
              child: const Text('停止'),
            )
          : canOpen
              ? const Icon(Icons.chevron_right)
              : null,
      onTap: canOpen ? () => context.push(sessionRoute(sessionId)) : null,
    );
  }
}
