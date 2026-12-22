import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/host.dart';
import '../../data/inbox.dart';
import '../common/adaptive.dart';

const _health = {
  InboxStatus.loading: '連線中',
  InboxStatus.online: '線上',
  InboxStatus.offline: '離線',
  InboxStatus.denied: '授權已失效',
  InboxStatus.mismatch: 'Bridge 識別碼不符',
  InboxStatus.unsupported: '請更新或使用安全連線',
};
const _labels = {
  InboxKind.request: '待處理',
  InboxKind.conversation: '對話',
  InboxKind.task: '背景任務',
  InboxKind.terminal: '終端機',
};
const _states = {
  'permission': '待批准',
  'elicitation': '待回覆',
  'waiting': '等待回覆',
  'requires_action': '待處理',
  'running': '執行中',
  'queued': '排隊中',
  'cancelling': '停止中',
  'completed': '已完成',
  'paused': '已暫停',
  'cancelled': '已取消',
  'failed': '失敗',
  'error': '失敗',
  'interrupted': '中斷',
  'active': '已啟用',
  'unchanged': '沒有變化',
  'busy': '對話忙碌',
};

class AllBridgesPage extends StatefulWidget {
  const AllBridgesPage({super.key, this.createInbox});
  final AllBridgesInbox Function()? createInbox;

  @override
  State<AllBridgesPage> createState() => _AllBridgesPageState();
}

class _AllBridgesPageState extends State<AllBridgesPage> {
  late final _inbox = widget.createInbox?.call() ?? AllBridgesInbox();
  List<HostConfig>? _hosts;
  bool _opening = false;
  InboxKind? _filter;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    _poll = Timer.periodic(const Duration(seconds: 30), (_) {
      if (_opening ||
          _inbox.loading ||
          WidgetsBinding.instance.lifecycleState != AppLifecycleState.resumed ||
          ModalRoute.of(context)?.isCurrent != true) {
        return;
      }
      final state = AppScope.read(context);
      if (!state.dataSaver) unawaited(_inbox.refresh(state.hosts));
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final next = AppScope.of(context).hosts;
    if (_hosts == next) return;
    _hosts = next;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !_opening && next == _hosts) {
        unawaited(_inbox.refresh(next));
      }
    });
  }

  @override
  void dispose() {
    _poll?.cancel();
    _inbox.dispose();
    super.dispose();
  }

  Future<void> _open(HostConfig host, InboxRow? item) async {
    if (_opening) return;
    setState(() => _opening = true);
    final state = AppScope.read(context);
    final ready = await state.activateInboxHost(host);
    if (!mounted) return;
    setState(() => _opening = false);
    if (!ready) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('無法連上指定電腦，請重新整理')));
      unawaited(_inbox.refresh(state.hosts));
      return;
    }
    final router = GoRouter.of(context);
    router.go('/');
    if (item != null) router.push(item.route(state.companionHome));
  }

  Widget _row(AppState state, HostConfig host, InboxRow item) {
    final at = item.at;
    final time = at == null || at <= 0 || at > 8640000000000000
        ? null
        : DateTime.fromMillisecondsSinceEpoch(
            at,
          ).toLocal().toString().substring(5, 16);
    final icon = switch (item.kind) {
      InboxKind.request => Icons.pending_actions_rounded,
      InboxKind.conversation => Icons.chat_bubble_outline_rounded,
      InboxKind.task => Icons.schedule_rounded,
      InboxKind.terminal => Icons.terminal_rounded,
    };
    return ListTile(
      leading: Icon(
        icon,
        color: item.kind == InboxKind.request
            ? Theme.of(context).colorScheme.primary
            : null,
      ),
      title: Text(item.title, maxLines: 2, overflow: TextOverflow.ellipsis),
      subtitle: Text(
        [
          state.bridgeLabel(host),
          _states[item.status] ?? item.status,
          if (item.extra != null && item.kind == InboxKind.task)
            '上次：${_states[item.extra] ?? item.extra}',
          if (item.extra != null && item.kind != InboxKind.task) item.extra!,
          if (time != null) item.kind == InboxKind.request ? '$time 到期' : time,
        ].join(' · '),
      ),
      trailing: const Icon(Icons.chevron_right_rounded),
      onTap: _opening ? null : () => _open(host, item),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    return ListenableBuilder(
      listenable: _inbox,
      builder: (context, _) {
        final nodes = _inbox.nodes.where((n) => state.hosts.contains(n.host));
        final groups = <Widget>[];
        for (final kind in InboxKind.values) {
          if (_filter != null && _filter != kind) continue;
          final rows = [
            for (final node in nodes)
              for (final row in node.rows)
                if (row.kind == kind) (node.host, row),
          ];
          if (rows.isEmpty) continue;
          rows.sort((a, b) {
            final left = a.$2, right = b.$2;
            final order = (left.at ?? 0).compareTo(right.at ?? 0);
            if (kind == InboxKind.request) return order;
            if ((left.status == 'running') != (right.status == 'running')) {
              return left.status == 'running' ? -1 : 1;
            }
            return -order;
          });
          groups.add(
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 18, 16, 4),
              child: Text(
                '${_labels[kind]} · ${rows.length}',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
          );
          for (final (host, row) in rows) {
            groups.add(_row(state, host, row));
          }
        }
        return Scaffold(
          appBar: AppBar(
            title: const Text('All Bridges'),
            leading: BackButton(onPressed: () => context.go('/')),
            actions: [
              IconButton(
                tooltip: '重新整理',
                icon: const Icon(Icons.refresh_rounded),
                onPressed: _opening || _inbox.loading
                    ? null
                    : () => _inbox.refresh(state.hosts),
              ),
            ],
          ),
          body: ContentFrame(
            child: RefreshIndicator(
              onRefresh: () async {
                if (!_opening && !_inbox.loading) {
                  await _inbox.refresh(state.hosts);
                }
              },
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.only(bottom: 48),
                children: [
                  if (_inbox.loading || _opening)
                    const LinearProgressIndicator(),
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 16,
                      vertical: 8,
                    ),
                    child: Wrap(
                      spacing: 8,
                      children: [
                        for (final node in nodes)
                          ActionChip(
                            avatar: Icon(
                              Icons.circle,
                              size: 10,
                              color: node.status == InboxStatus.online
                                  ? Theme.of(context).colorScheme.primary
                                  : Theme.of(context).colorScheme.outline,
                            ),
                            label: Text(
                              '${state.bridgeLabel(node.host)} · ${_health[node.status]}${node.partial ? '（部分資料無法載入）' : ''}',
                            ),
                            onPressed:
                                node.status != InboxStatus.online || _opening
                                ? null
                                : () => _open(node.host, null),
                          ),
                      ],
                    ),
                  ),
                  const Divider(),
                  SingleChildScrollView(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    scrollDirection: Axis.horizontal,
                    child: Row(
                      children: [
                        for (final kind in InboxKind.values)
                          Padding(
                            padding: const EdgeInsets.only(right: 8),
                            child: FilterChip(
                              label: Text(_labels[kind]!),
                              selected: _filter == kind,
                              onSelected: (selected) => setState(
                                () => _filter = selected ? kind : null,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  if (!_inbox.loading && groups.isEmpty)
                    const Padding(
                      padding: EdgeInsets.all(24),
                      child: Text('沒有符合的項目'),
                    ),
                  ...groups,
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}
