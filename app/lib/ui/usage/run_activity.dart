import 'dart:async';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/bridge_client.dart';
import '../common/adaptive.dart';
import '../common/widgets.dart';
import 'run_artifacts.dart';

typedef _Json = Map<String, dynamic>;
List<_Json> _rows(dynamic data) =>
    (data as List? ?? []).whereType<_Json>().toList();
String runRoute({String? session, String? run, String? prompt}) => Uri(
  path: '/runs',
  queryParameters: {'session': ?session, 'run': ?run, 'prompt': ?prompt},
).toString();
const _states = {
  'queued': '排隊中',
  'running': '執行中',
  'waiting': '等待回覆',
  'paused': '已暫停',
  'cancelling': '停止中',
  'completed': '完成',
  'failed': '失敗',
  'cancelled': '已停止',
  'interrupted': '中斷',
};
const _kinds = {
  'interactive': '對話',
  'delegated': '子任務',
  'background': '背景',
  'scheduled': '排程',
  'observed': '外部執行',
};
const _receipts = {
  'prepared': '已準備',
  'dispatching': '執行中',
  'confirmed': '已確認',
  'failed': '失敗',
  'unknown': '結果不明',
  'reconciled': '已查核',
};
String _when(dynamic ms) => ms is int
    ? DateTime.fromMillisecondsSinceEpoch(ms).toString().substring(5, 16)
    : '—';
String _status(_Json r) => [
  if (r['delivery'] == 'silent') '靜音',
  _states[r['state']] ?? '未知',
].join(' · ');
IconData _icon(_Json r) => switch (r['state']) {
  'completed' => Icons.check_circle_outline_rounded,
  'waiting' => Icons.pending_actions_rounded,
  'failed' || 'interrupted' => Icons.error_outline_rounded,
  'running' => Icons.play_circle_outline_rounded,
  _ => Icons.schedule_rounded,
};

class RunActivityPage extends StatefulWidget {
  const RunActivityPage({super.key, this.session, this.runId, this.promptId});
  final String? session, runId, promptId;
  @override
  State<RunActivityPage> createState() => _RunActivityPageState();
}

class _RunActivityPageState extends State<RunActivityPage> {
  BridgeClient? client;
  bool get detail => widget.runId != null || widget.promptId != null;
  final runs = <_Json>[];
  _Json? info;
  int? before;
  int version = 0;
  bool loading = true, failed = false;
  Timer? debounce;
  StreamSubscription<Map<String, dynamic>>? updates;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final next = AppScope.of(context).client;
    if (client == next) return;
    updates?.cancel();
    debounce?.cancel();
    client = next;
    info = null;
    runs.clear();
    before = null;
    version++;
    updates = client?.activity.listen((a) {
      if (a['deleted'] == true && widget.session == a['sessionId']) {
        version++;
        setState(() {
          info = null;
          runs.clear();
          loading = false;
          failed = true;
        });
        return;
      }
      if ((widget.session == null || widget.session == a['sessionId']) &&
          !loading &&
          runs.length <= 50 &&
          debounce?.isActive != true) {
        debounce = Timer(const Duration(milliseconds: 800), () => load());
      }
    });
    if (client != null) unawaited(load());
  }

  @override
  void dispose() {
    updates?.cancel();
    debounce?.cancel();
    super.dispose();
  }

  Future<void> load({bool older = false}) async {
    final c = client;
    if (c == null) return;
    final ticket = ++version;
    setState(() {
      loading = true;
      failed = false;
    });
    try {
      final data =
          await c.request('_codeaw/runs/${detail ? 'get' : 'list'}', {
                'sessionId': ?widget.session,
                if (widget.session == null) 'all': true,
                if (older) 'before': ?before,
                if (detail) ...{
                  'runId': ?widget.runId,
                  'promptId': ?widget.promptId,
                  'artifacts': true,
                },
              })
              as _Json;
      if (!mounted || ticket != version) return;
      if (detail) {
        info = data;
      } else {
        if (!older) runs.clear();
        runs.addAll(_rows(data['runs']));
        before = data['nextBefore'] as int?;
      }
    } catch (_) {
      if (mounted && ticket == version) failed = true;
    } finally {
      if (mounted && ticket == version) {
        setState(() {
          loading = false;
        });
      }
    }
  }

  String name(_Json r) {
    final id = r['sessionId'] as String;
    final state = AppScope.read(context);
    if (r['backendId'] == 'connected-tako') return '委派 · Tako 執行';
    if (id.startsWith('connected:')) return 'Tako · 電腦執行';
    return state.sessions?.byId(id)?.displayTitle ??
        client?.agent(r['agentId'])?.name ??
        r['agentId'] ??
        '對話';
  }

  Widget tile(_Json r, {String? relation}) => ListTile(
    leading: Icon(
      _icon(r),
      color: const ['failed', 'interrupted'].contains(r['state'])
          ? Theme.of(context).colorScheme.error
          : null,
    ),
    title: Text(
      [?relation, name(r)].join(' · '),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
    ),
    subtitle: Text(
      [
        _when(r['createdAt']),
        _kinds[r['kind']] ?? '其他',
        _status(r),
      ].join(' · '),
    ),
    trailing: const Icon(Icons.chevron_right),
    onTap: () =>
        context.push(runRoute(session: r['sessionId'], run: r['runId'])),
  );
  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Text(detail ? '執行詳情' : '執行紀錄'),
      actions: [
        IconButton(
          tooltip: '重新整理',
          icon: const Icon(Icons.refresh),
          onPressed: loading ? null : load,
        ),
      ],
    ),
    body: client == null
        ? const Center(child: Text('尚未連線'))
        : ContentScrollFrame(
            builder: (context, padding) => RefreshIndicator(
              onRefresh: load,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: padding + const EdgeInsets.fromLTRB(12, 8, 12, 40),
                children: [
                  if (loading) const LinearProgressIndicator(),
                  if (failed)
                    ListTile(
                      title: const Text('無法更新執行紀錄'),
                      trailing: const Icon(Icons.refresh),
                      onTap: load,
                    ),
                  if (!detail) ...[
                    if (widget.session != null)
                      ListTile(
                        title: const Text('查看所有對話'),
                        leading: const Icon(Icons.history),
                        onTap: () => context.push('/runs'),
                      ),
                    if (!loading && !failed && runs.isEmpty)
                      const Center(child: Text('尚無執行紀錄')),
                    for (final r in runs) tile(r),
                    if (before != null)
                      TextButton(
                        onPressed: loading ? null : () => load(older: true),
                        child: const Text('載入較早紀錄'),
                      ),
                  ] else if (info case final data?)
                    ...details(data),
                ],
              ),
            ),
          ),
  );
  Widget section(String title) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 20, 16, 6),
    child: Text(title, style: Theme.of(context).textTheme.titleSmall),
  );
  List<Widget> details(_Json data) {
    final r = data['run'] as _Json;
    final files = _rows(data['artifacts']);
    final receipts = _rows(data['receipts']);
    final children = _rows(data['children']);
    final reason = r['reason'];
    final foreign = r['backendId'] == 'connected-tako';
    final connected = foreign || r['backendId'] == 'connected-text';
    return [
      ListTile(
        leading: Icon(_icon(r)),
        title: Text(name(r)),
        subtitle: Text('${_status(r)} · ${_when(r['createdAt'])}'),
        trailing: connected ? null : const Icon(Icons.forum_outlined),
        onTap: connected ? null : () => context.push(
          AppScope.read(context).routeForSession(r['sessionId']),
        ),
      ),
      if (foreign)
        const ListTile(
          title: Text('Tako 擁有這筆執行'),
          subtitle: Text('此處僅記錄本機的預算與追蹤狀態。請在設定 → Tako 代理委派核對最新收據。'),
        ),
      if (reason != null)
        ListTile(
          title: Text(
            const {
                  'quota': '額度不足',
                  'budget': '超出預算',
                  'input': '需要回覆',
                  'approval': '需要批准',
                  'timeout': '執行逾時',
                  'blocked': '已阻擋',
                  'restart': '電腦重新啟動',
                }[reason] ??
                '$reason',
          ),
        ),
      if (data['budget'] case final Map budget) RunBudget(budget: budget),
      if (data['parent'] != null ||
          data['origin'] != null ||
          children.isNotEmpty) ...[
        section('相關執行'),
        if (data['parent'] case final _Json parent)
          tile(parent, relation: '上層'),
        if (data['origin'] case final _Json origin)
          tile(origin, relation: '觸發來源'),
        for (final child in children) tile(child, relation: '子任務'),
      ],
      if (files.isNotEmpty) ...[
        section('產出檔案'),
        for (final f in files)
          ListTile(
            leading: const Icon(Icons.insert_drive_file_outlined),
            title: Text(
              f['name'],
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
            subtitle: Text(formatBytes(f['size'])),
            onTap: () => context.push(
              Uri(
                path: '/file',
                queryParameters: {'path': f['path'] as String},
              ).toString(),
            ),
          ),
      ],
      if (!foreign && r['state'] == 'completed' &&
          (files.isNotEmpty || r['promptId'] != null))
        RunArtifacts(
          key: ValueKey((client, r['runId'])),
          request: client!.request,
          files: files,
          runId: r['runId'] as String,
          sessionId: r['sessionId'] as String,
        ),
      if (receipts.isNotEmpty) ...[
        section('操作紀錄'),
        for (final op in receipts)
          ExpansionTile(
            title: Text('${op['capability']}'),
            subtitle: Text(_receipts[op['status']] ?? '未知'),
            children: [SelectableText('${op['operationId']}')],
          ),
      ],
      _RunEvents(key: ValueKey(r['runId']), client: client!, run: r),
      ExpansionTile(
        title: const Text('識別資訊'),
        children: [
          SelectableText(
            [
              for (final key in [
                'runId',
                'sessionId',
                'taskId',
                'scheduleId',
                'occurrenceId',
                'attempt',
              ])
                if (r[key] != null) '$key: ${r[key]}',
            ].join('\n'),
          ),
        ],
      ),
    ];
  }
}

class RunBudget extends StatelessWidget {
  const RunBudget({super.key, required this.budget});
  final Map budget;
  @override
  Widget build(BuildContext context) {
    final limits = budget['limits'] as Map? ?? {};
    final usage = budget['usage'];
    final scheme = Theme.of(context).colorScheme;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('共用預算', style: Theme.of(context).textTheme.titleMedium),
            for (final e in const {
              'models': '模型呼叫',
              'tools': '工具呼叫',
              'children': '子任務',
            }.entries)
              if (budget[e.key] is num && limits[e.key] is num) ...[
                const SizedBox(height: 14),
                Row(
                  children: [
                    Expanded(child: Text(e.value)),
                    Text('${budget[e.key]} / ${limits[e.key]}'),
                  ],
                ),
                const SizedBox(height: 6),
                LinearProgressIndicator(
                  borderRadius: BorderRadius.circular(6),
                  minHeight: 6,
                  value: limits[e.key] > 0
                      ? (budget[e.key] / limits[e.key])
                            .clamp(0.0, 1.0)
                            .toDouble()
                      : 0,
                ),
              ],
            const SizedBox(height: 16),
            Text(
              [
                if (limits['minutes'] != null) '上限 ${limits['minutes']} 分鐘',
                if (usage == 'reported' || usage == 'partial')
                  '${budget['tokens']} tokens${usage == 'partial' ? '（部分回報）' : ''}'
                else
                  'Token 用量未知',
              ].join(' · '),
              style: TextStyle(color: scheme.onSurfaceVariant),
            ),
          ],
        ),
      ),
    );
  }
}

/// Fetch only when expanded; ordinary activity updates never fetch a transcript.
class _RunEvents extends StatefulWidget {
  const _RunEvents({super.key, required this.client, required this.run});
  final BridgeClient client;
  final _Json run;
  @override
  State<_RunEvents> createState() => _RunEventsState();
}

class _RunEventsState extends State<_RunEvents> {
  final events = <_Json>[];
  bool busy = false, failed = false, open = false;
  int? after;
  @override
  void didUpdateWidget(_RunEvents old) {
    super.didUpdateWidget(old);
    if (open &&
        !busy &&
        after == null &&
        old.run['revision'] != widget.run['revision']) {
      unawaited(load());
    }
  }

  Future<void> load() async {
    if (busy) return;
    setState(() {
      busy = true;
      failed = false;
    });
    try {
      final data =
          await widget.client.request('_codeaw/runs/events', {
                'sessionId': widget.run['sessionId'],
                'runId': widget.run['runId'],
                'after': ?after ?? events.lastOrNull?['seq'],
              })
              as _Json;
      if (!mounted) return;
      events.addAll(_rows(data['events']));
      after = data['nextAfter'] as int?;
    } catch (_) {
      failed = true;
    } finally {
      if (mounted) {
        setState(() => busy = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) => ExpansionTile(
    title: const Text('執行時間軸'),
    onExpansionChanged: (expanded) {
      open = expanded;
      if (expanded && after == null) {
        unawaited(load());
      }
    },
    children: [
      for (final event in events)
        ListTile(
          dense: true,
          leading: const Icon(Icons.circle_outlined, size: 14),
          title: Text(
            _states[event['payload']?['state']] ?? '${event['type']}',
          ),
          trailing: Text(_when(event['occurredAt'])),
        ),
      if (busy)
        const LinearProgressIndicator()
      else if (failed || after != null)
        TextButton(onPressed: load, child: Text(failed ? '重試' : '載入更多')),
    ],
  );
}
