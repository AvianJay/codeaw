import 'package:flutter/material.dart';

import '../../data/bridge_client.dart';
import '../../data/models.dart';
import 'package:go_router/go_router.dart';
import '../usage/run_activity.dart';

/// A shortcut to the original approval, not a second, less informed way to grant it.
class RuntimeInbox extends StatelessWidget {
  const RuntimeInbox({
    super.key,
    required this.client,
    required this.sessions,
    required this.onOpen,
  });
  final BridgeClient client;
  final List<SessionSummary> sessions;
  final ValueChanged<String> onOpen;

  Future<void> _review(
    BuildContext context,
    InboxEntry item,
    String title,
  ) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('確認操作結果'),
        scrollable: true,
        content: Text(
          '$title\n${item.kind} · ${DateTime.fromMillisecondsSinceEpoch(item.timestamp)}\n操作 ID：${item.operationId}\n\n請先到對話及操作目標查核結果。標記後將從待辦移除，不會重試或復原操作。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('返回'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('我已查核結果'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    try {
      await client.reconcile(item);
    } catch (_) {
      if (context.mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('操作狀態已變更或連線失敗，請重新整理')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final names = {
      for (final session in sessions) session.id: session.displayTitle,
    };
    return Card(
      margin: const EdgeInsets.fromLTRB(12, 6, 12, 6),
      child: Column(
        children: [
          if (client.inboxUnavailable)
            ListTile(
              title: const Text('無法更新待辦'),
              trailing: const Icon(Icons.refresh),
              onTap: client.refreshInbox,
            ),
          for (final entry in client.inbox)
            _row(context, entry, names[entry.sessionId] ?? entry.sessionId),
        ],
      ),
    );
  }

  Widget _row(BuildContext context, InboxEntry entry, String title) {
    final uncertain = entry.operationId != null;
    final time = TimeOfDay.fromDateTime(
      DateTime.fromMillisecondsSinceEpoch(entry.timestamp),
    ).format(context);
    final action = entry.kind == 'permission' ? '待批准' : '待回覆';
    return ListTile(
      dense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 12),
      title: Text(title, overflow: TextOverflow.ellipsis, maxLines: 1),
      subtitle: Text(
        uncertain ? '結果不明 · ${entry.kind} · $time' : '$action · $time 到期',
      ),
      leading: client.supportsRunActivity && entry.runId != null
          ? IconButton(tooltip: '查看執行詳情', icon: const Icon(Icons.history_rounded),
              onPressed: () => context.push(runRoute(session: entry.sessionId, run: entry.runId))) : null,
      trailing: uncertain
          ? TextButton(
              onPressed: () => _review(context, entry, title),
              child: const Text('查核'),
            )
          : const Icon(Icons.chevron_right),
      onTap: () => entry.sessionId.startsWith('connected:')
          ? context.push(runRoute(session: entry.sessionId, run: entry.runId))
          : onOpen(entry.sessionId),
    );
  }
}
