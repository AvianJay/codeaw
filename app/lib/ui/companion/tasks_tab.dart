import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

import '../../data/companion.dart';
import '../../main.dart' show sessionRoute;
import '../../util/uuid.dart';
import '../common/error_text.dart';
import '../usage/run_activity.dart';

typedef _Json = Map<String, dynamic>;
List<_Json> _rows(dynamic list) =>
    (list as List? ?? []).whereType<_Json>().toList();
const _status = {
  'running': '執行中',
  'completed': '已完成',
  'cancelled': '已取消',
  'failed': '失敗',
  'interrupted': '中斷',
  'unchanged': '沒有變化',
  'busy': '對話忙碌',
};

class TasksTab extends StatefulWidget {
  const TasksTab({super.key, required this.api, this.taskId});
  final CompanionApi api;
  final String? taskId;
  @override
  State<TasksTab> createState() => _TasksTabState();
}

class _TasksTabState extends State<TasksTab> {
  late Future<_Json> load = widget.api.tasks();
  bool busy = false;
  Timer? poll;
  @override
  void dispose() {
    poll?.cancel();
    super.dispose();
  }

  void refresh() {
    poll?.cancel();
    setState(() {
      load = widget.api.tasks();
    });
  }

  void message(String text) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  Future<void> act(Future<void> Function() action) async {
    if (busy) return;
    setState(() => busy = true);
    try {
      await action();
    } catch (e) {
      if (mounted) message(errorText(e.toString()));
    } finally {
      if (mounted) {
        busy = false;
        refresh();
      }
    }
  }

  Future<void> add(_Json data, [_Json? existing]) async {
    final task = await showDialog<_Json>(
      context: context,
      builder: (_) => TaskEditor(data: data, existing: existing),
    );
    if (mounted && task != null) {
      if (existing != null) {
        await act(() => widget.api.updateTask(existing['id'] as String, task));
      } else {
        await act(() => widget.api.createTask(task));
      }
    }
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<_Json>(
    future: load,
    builder: (context, s) {
      if (s.hasError) {
        return Center(
          child: TextButton(
            onPressed: refresh,
            child: const Text('無法載入任務 · 重試'),
          ),
        );
      }
      if (!s.hasData) return const Center(child: CircularProgressIndicator());
      final data = s.data!;
      final paused = data['paused'] == true;
      final tasks = _rows(data['tasks']).reversed.toList();
      final selected = tasks.where((t) => t['id'] == widget.taskId).firstOrNull;
      if (selected != null) {
        tasks.remove(selected);
        tasks.insert(0, selected);
      }
      if (s.connectionState == ConnectionState.done &&
          tasks.any(
            (t) => _rows(t['history']).firstOrNull?['status'] == 'running',
          ) &&
          poll?.isActive != true) {
        poll = Timer(const Duration(seconds: 4), refresh);
      }
      return RefreshIndicator(
        onRefresh: () async {
          refresh();
          await load;
        },
        child: ListView(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          children: [
            Row(
              children: [
                Expanded(
                  child: SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(paused ? '夥伴已暫停' : '夥伴運作中'),
                    value: !paused,
                    onChanged: busy
                        ? null
                        : (v) => act(() async {
                            await widget.api.configure({'paused': !v});
                          }),
                  ),
                ),
                IconButton(
                  tooltip: '複製夥伴設定',
                  icon: const Icon(Icons.ios_share_rounded),
                  onPressed: () => act(() async {
                    final profile = await widget.api.exportProfile();
                    await Clipboard.setData(
                      ClipboardData(
                        text: const JsonEncoder.withIndent(
                          '  ',
                        ).convert(profile),
                      ),
                    );
                    if (mounted) message('已複製設定，不含金鑰與記憶');
                  }),
                ),
                IconButton(
                  tooltip: '重新整理任務',
                  icon: const Icon(Icons.refresh_rounded),
                  onPressed: refresh,
                ),
              ],
            ),
            if (paused) const Text('對話與排程已暫停，進行中的回合會繼續。'),
            const SizedBox(height: 8),
            if (widget.taskId != null && selected == null) const Text('找不到指定的任務'),
            FilledButton.tonalIcon(
              onPressed: busy ? null : () => add(data),
              icon: const Icon(Icons.add),
              label: const Text('新增任務'),
            ),
            for (final t in tasks.where((t) => t['state'] != 'archived'))
              tile(t, paused, tasks, data),
            if (tasks.any((t) => t['state'] == 'archived'))
              ExpansionTile(
                initiallyExpanded: selected?['state'] == 'archived',
                title: const Text('已封存'),
                children: [
                  for (final t in tasks.where((t) => t['state'] == 'archived'))
                    tile(t, paused, tasks, data),
                ],
              ),
          ],
        ),
      );
    },
  );
  Widget tile(_Json t, bool paused, List<_Json> tasks, _Json data) {
    final history = _rows(t['history']);
    final trigger = t['trigger'];
    final when = switch (trigger['kind']) {
      'daily' => '每天 ${trigger['time']}',
      'interval' => '每 ${trigger['everyMinutes']} 分鐘',
      'cron' => 'Cron ${trigger['cron']}',
      'event' => switch (trigger['event']) {
          'acp_turn_failed' => '當 ${trigger['agentId'] ?? '任何 Agent'} 回合失敗',
          'quota_recovered' => '當 ${trigger['agentId'] ?? 'CPA'} 額度恢復',
          _ => '當 ${trigger['agentId'] ?? '任何 Agent'} 回合完成',
        },
      'after' =>
        '${tasks.where((x) => x['id'] == trigger['taskId']).firstOrNull?['label'] ?? '前置任務'} 完成後',
      _ => '手動',
    };
    final active = t['state'] == 'active';
    final archived = t['state'] == 'archived';
    final last = history.firstOrNull?['status'];
    return ExpansionTile(
      key: PageStorageKey(t['id']),
      initiallyExpanded: t['id'] == widget.taskId,
      title: Text(t['label']),
      subtitle: Text(
        [
          when,
          if (!active && !archived) '已暫停',
          if (last != null) _status[last] ?? '',
        ].join(' · '),
      ),
      children: [
        ListTile(
          title: Text(t['prompt']),
          subtitle: Text(
            [
              t['worker']?['sessionId'] ?? '夥伴',
              if (t['memory'] != null) '監看 ${t['memory']}',
              if (t['delivery'] == 'silent') '靜音',
            ].join(' · '),
          ),
        ),
        if (!archived)
          Wrap(
            children: [
              TextButton(
                onPressed: busy || paused || !active || last == 'running'
                    ? null
                    : () => act(() async {
                        final a = await widget.api.runTask(
                          t['id'],
                          requestUuid(),
                        );
                        if (mounted) message(_status[a['status']] ?? '已送出');
                      }),
                child: const Text('立即執行'),
              ),
              TextButton(
                onPressed: busy || last == 'running'
                    ? null
                    : () => add(data, t),
                child: const Text('編輯'),
              ),
              TextButton(
                onPressed: busy
                    ? null
                    : () => act(
                        () => widget.api.setTaskState(
                          t['id'],
                          active ? 'paused' : 'active',
                        ),
                      ),
                child: Text(active ? '暫停' : '繼續'),
              ),
              TextButton(
                onPressed: busy
                    ? null
                    : () async {
                        final ok = await showDialog<bool>(
                          context: context,
                          builder: (ctx) => AlertDialog(
                            title: const Text('永久封存任務？'),
                            content: const Text('保留紀錄，不再觸發後續任務。'),
                            actions: [
                              TextButton(
                                onPressed: () => Navigator.pop(ctx),
                                child: const Text('取消'),
                              ),
                              TextButton(
                                onPressed: () => Navigator.pop(ctx, true),
                                child: const Text('封存'),
                              ),
                            ],
                          ),
                        );
                        if (mounted && ok == true) {
                          await act(
                            () => widget.api.setTaskState(t['id'], 'archived'),
                          );
                        }
                      },
                child: const Text('封存'),
              ),
            ],
          ),
        for (final a in history)
          ListTile(
            dense: true,
            title: Text(
              [
                _status[a['status']] ?? '',
                if (a['silent'] == true) '靜音',
              ].join(' · '),
            ),
            subtitle: Text(
              DateTime.fromMillisecondsSinceEpoch(
                a['at'],
              ).toString().substring(0, 16),
            ),
            trailing: a['sessionId'] == null
                ? null
                : const Icon(Icons.chevron_right),
            onTap: a['sessionId'] == null
                ? null
                : () => context.push(widget.api.client.supportsRunActivity && a['runId'] != null
                    ? runRoute(session: a['sessionId'], run: a['runId']) : sessionRoute(a['sessionId'])),
          ),
      ],
    );
  }
}

class TaskEditor extends StatefulWidget {
  const TaskEditor({super.key, required this.data, this.existing});
  final Map<String, dynamic> data;
  final Map<String, dynamic>? existing;
  @override
  State<TaskEditor> createState() => _TaskEditorState();
}

const _taskSafeTools = <String, String>{
  'mcp__codeaw__get_cpa_quota': 'CPA 額度',
  'mcp__codeaw__list_conversations': '對話清單',
  'git_pr_workflow': 'Git/PR 唯讀',
  'board_ticket': '工單唯讀',
  'read_file': '讀取檔案',
  'search_web': '網頁搜尋',
  'fetch_url': '抓取網頁',
};

class _TaskEditorState extends State<TaskEditor> {
  late String label = (widget.existing?['label'] as String?) ?? '',
      prompt = (widget.existing?['prompt'] as String?) ?? '',
      kind = (widget.existing?['trigger']?['kind'] as String?) ?? 'manual',
      memory = (widget.existing?['memory'] as String?) ?? '',
      after = (widget.existing?['trigger']?['taskId'] as String?) ?? '',
      cron = (widget.existing?['trigger']?['cron'] as String?) ?? '0 9 * * 1-5',
      eventKind = (widget.existing?['trigger']?['event'] as String?) ?? 'acp_turn_completed',
      eventAgent = (widget.existing?['trigger']?['agentId'] as String?) ?? '',
      worker = (widget.existing?['worker']?['sessionId'] as String?) ?? '';
  late bool silent = widget.existing?['delivery'] == 'silent', confirmed = widget.existing?['worker'] != null;
  late TimeOfDay time = _initTime(widget.existing?['trigger']?['time'] as String?);
  late int? interval = (widget.existing?['trigger']?['everyMinutes'] as num?)?.toInt() ?? 60;
  late final Set<String> allowedTools = {
    ...((widget.existing?['allowedTools'] as List?) ?? const []).whereType<String>(),
  };

  static TimeOfDay _initTime(String? raw) {
    final m = RegExp(r'^(\d\d):(\d\d)$').firstMatch(raw ?? '');
    return m == null ? const TimeOfDay(hour: 8, minute: 0) : TimeOfDay(hour: int.parse(m[1]!), minute: int.parse(m[2]!));
  }
  Widget choose(
    String label,
    String value,
    Map<String, String> options,
    ValueChanged<String> changed,
  ) => DropdownButtonFormField<String>(
    initialValue: value,
    isExpanded: true,
    decoration: InputDecoration(labelText: label),
    items: [
      for (final e in options.entries)
        DropdownMenuItem(
          value: e.key,
          child: Text(e.value, overflow: TextOverflow.ellipsis),
        ),
    ],
    onChanged: (v) => setState(() {
      changed(v!);
      confirmed = false;
    }),
  );
  @override
  Widget build(BuildContext context) {
    final tasks = _rows(
      widget.data['tasks'],
    ).where((t) => t['state'] != 'archived' && t['id'] != widget.existing?['id']);
    final workers = _rows(widget.data['workers']);
    final target = workers.where((w) => w['sessionId'] == worker).firstOrNull;
    final memories = widget.data['memories'] as List? ?? [];
    final clock =
        '${time.hour.toString().padLeft(2, '0')}:${time.minute.toString().padLeft(2, '0')}';
    final valid =
        label.trim().isNotEmpty &&
        prompt.trim().isNotEmpty &&
        (kind != 'after' || after.isNotEmpty) &&
        (kind != 'cron' || cron.trim().split(RegExp(r'\s+')).length == 5) &&
        (kind != 'interval' ||
            (interval != null && interval! >= 5 && interval! <= 10080)) &&
        (target == null || confirmed);
    return AlertDialog(
      scrollable: true,
      title: Text(widget.existing == null ? '新增任務' : '編輯任務'),
      content: SizedBox(
        width: 420,
        child: Column(
          spacing: 12,
          mainAxisSize: MainAxisSize.min,
          children: [
            TextFormField(
              initialValue: label,
              decoration: const InputDecoration(
                labelText: '名稱',
                counterText: '',
              ),
              maxLength: 80,
              onChanged: (v) => setState(() => label = v),
            ),
            TextFormField(
              initialValue: prompt,
              decoration: const InputDecoration(
                labelText: '執行內容',
                counterText: '',
              ),
              minLines: 2,
              maxLines: 5,
              maxLength: 8000,
              onChanged: (v) => setState(() {
                prompt = v;
                confirmed = false;
              }),
            ),
            choose('觸發方式', kind, {
              'manual': '手動',
              'daily': '每天',
              'interval': '固定間隔',
              'cron': 'Cron 排程',
              'event': 'Bridge 事件觸發',
              if (tasks.isNotEmpty) 'after': '其他任務完成後',
            }, (v) => kind = v),
            if (kind == 'event') ...[
              choose('監聽事件', eventKind, {
                'acp_turn_completed': 'ACP 對話回合完成',
                'acp_turn_failed': 'ACP 對話回合失敗',
                'quota_recovered': 'CPA 額度恢復',
              }, (v) => eventKind = v),
              TextFormField(
                initialValue: eventAgent,
                decoration: const InputDecoration(
                  labelText: '限定 Agent ID（選填，留空監聽全部）',
                  hintText: '例如 claude、codex',
                ),
                onChanged: (v) => setState(() => eventAgent = v),
              ),
            ],
            if (kind == 'cron')
              TextFormField(
                initialValue: cron,
                decoration: const InputDecoration(labelText: 'Cron（分 時 日 月 星期）', hintText: '0 9 * * 1-5'),
                onChanged: (v) => setState(() => cron = v),
              ),
            if (kind == 'after')
              choose('前置任務', after, {
                '': '選擇任務',
                for (final t in tasks) t['id']: t['label'],
              }, (v) => after = v),
            if (kind == 'interval')
              TextFormField(
                initialValue: '$interval',
                keyboardType: TextInputType.number,
                decoration: const InputDecoration(labelText: '間隔分鐘（5–10080）'),
                onChanged: (v) => setState(() {
                  interval = int.tryParse(v);
                  confirmed = false;
                }),
              ),
            if (kind == 'daily')
              ListTile(
                title: Text('電腦時間 $clock'),
                onTap: () async {
                  final v = await showTimePicker(
                    context: context,
                    initialTime: time,
                  );
                  if (mounted && v != null) {
                    setState(() {
                      time = v;
                      confirmed = false;
                    });
                  }
                },
              ),
            if (memories.isNotEmpty)
              choose('執行條件', memory, {
                '': '每次執行',
                for (final m in memories) '$m': '$m 變更時',
              }, (v) => memory = v),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('完成時靜音'),
              value: silent,
              onChanged: (v) => setState(() => silent = v),
            ),
            if (workers.isNotEmpty)
              choose('執行者', worker, {
                '': '夥伴',
                for (final w in workers)
                  w['sessionId']:
                      '${w['agentId']} · ${w['title'] ?? w['sessionId']}',
              }, (v) => worker = v),
            if (target == null)
              Align(
                alignment: Alignment.centerLeft,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('喚醒時允許的唯讀工具', style: Theme.of(context).textTheme.labelMedium),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        for (final e in _taskSafeTools.entries)
                          FilterChip(
                            label: Text(e.value, style: const TextStyle(fontSize: 12)),
                            selected: allowedTools.contains(e.key),
                            onSelected: (v) => setState(() => v ? allowedTools.add(e.key) : allowedTools.remove(e.key)),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            if (target != null)
              CheckboxListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('授權在此對話執行'),
                subtitle: Text(
                  '${target['sessionId']}\n${target['cwd']}\n沿用該對話的歷史與工具權限。',
                ),
                value: confirmed,
                onChanged: (v) => setState(() => confirmed = v == true),
              ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: !valid
              ? null
              : () => Navigator.pop(context, <String, dynamic>{
                  'id': widget.existing?['id'] ?? requestUuid(),
                  'label': label,
                  'prompt': prompt,
                  'trigger': {
                    'kind': kind,
                    if (kind == 'interval') 'everyMinutes': interval,
                    if (kind == 'daily') 'time': clock,
                    if (kind == 'cron') 'cron': cron.trim(),
                    if (kind == 'event') ...{
                      'event': eventKind,
                      if (eventAgent.trim().isNotEmpty) 'agentId': eventAgent.trim(),
                    },
                    if (kind == 'after') 'taskId': after,
                  },
                  if (memory.isNotEmpty) 'memory': memory,
                  if (target == null && allowedTools.isNotEmpty) 'allowedTools': allowedTools.toList(),
                  if (target != null)
                    'worker': {
                      'sessionId': worker,
                      'fingerprint': target['fingerprint'],
                    },
                  'delivery': silent ? 'silent' : 'notify',
                }),
          child: Text(widget.existing == null ? '建立' : '儲存'),
        ),
      ],
    );
  }
}
