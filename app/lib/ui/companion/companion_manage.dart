import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../../main.dart' show sessionRoute;
import '../common/error_text.dart';
import '../files/file_export.dart';
import 'pet_sprite.dart';
import 'companion_provider_fields.dart';
import 'animation_draft.dart';
import 'portrait_editor.dart';
import 'persona_files.dart';
import 'tool_catalog.dart';
import 'tasks_tab.dart';
import 'board_tab.dart';
import '../usage/run_activity.dart';

/// Memory, schedules, activity and settings of the companion.
class CompanionManagePage extends StatelessWidget {
  const CompanionManagePage({super.key, this.tab, this.schedule, this.task});
  final String? schedule;
  final String? task;
  final String? tab;

  static const _tabs = ['board', 'memory', 'schedules', 'tasks', 'activity', 'tools', 'settings', 'channels'];

  @override
  Widget build(BuildContext context) {
    final api = AppScope.of(context).companion;
    if (api == null) return const Scaffold(body: Center(child: Text('尚未連線到電腦')));
    return DefaultTabController(
      length: _tabs.length,
      initialIndex: _tabs.indexOf(tab ?? 'board').clamp(0, _tabs.length - 1),
      child: Scaffold(
        appBar: AppBar(
          title: const Text('夥伴'),
          bottom: const TabBar(isScrollable: true, tabAlignment: TabAlignment.start, tabs: [
            Tab(text: '看板'),
            Tab(text: '記憶'),
            Tab(text: '排程'),
            Tab(text: '任務'),
            Tab(text: '動態'),
            Tab(text: '工具'),
            Tab(text: '設定'),
            Tab(text: '訊息平台'),
          ]),
        ),
        body: TabBarView(children: [
          OrchestratorBoardTab(api: api),
          _MemoryTab(api: api),
          _SchedulesTab(api: api),
          TasksTab(api: api, taskId: task),
          _ActivityTab(api: api, schedule: schedule),
          ToolCatalog(api: api),
          CompanionSettingsForm(key: ObjectKey(api), api: api),
          _ChannelsTab(api: api),
        ]),
      ),
    );
  }
}

class _ChannelsTab extends StatefulWidget {
  const _ChannelsTab({required this.api});
  final CompanionApi api;

  @override
  State<_ChannelsTab> createState() => _ChannelsTabState();
}

class _ChannelsTabState extends State<_ChannelsTab> {
  Future<Map<String, dynamic>>? _details;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _reload();
  }

  void _reload() {
    unawaited(widget.api.refresh());
    setState(() {
      _details = widget.api.channelSettings().catchError((_) => <String, dynamic>{});
    });
  }

  Future<void> _edit(String kind, String name, Map<String, dynamic> current) async {
    final tokenCtrl = TextEditingController();
    final idsCtrl = TextEditingController(
      text: ((current[kind == 'discord' ? 'allowedChannelIds' : 'allowedChatIds'] as List?) ?? const []).join(', '),
    );
    final usersCtrl = TextEditingController(
      text: ((current['allowedUserIds'] as List?) ?? const []).join(', '),
    );
    final baseUrlCtrl = TextEditingController(text: current['baseUrl'] as String? ?? '');
    String imessageMode = current['mode'] as String? ?? 'bluebubbles';
    String accessMode = current['accessMode'] as String? ?? 'chat';
    final configured = current['configured'] == true;

    final result = await showDialog<({String action, Map<String, dynamic>? config})>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) => AlertDialog(
          title: Text('設定 $name'),
          content: SingleChildScrollView(
            child: SizedBox(
              width: 420,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (kind == 'imessage') ...[
                    DropdownButtonFormField<String>(
                      initialValue: imessageMode,
                      decoration: const InputDecoration(labelText: '連線方式'),
                      items: const [
                        DropdownMenuItem(value: 'bluebubbles', child: Text('BlueBubbles（雙向收發）')),
                        DropdownMenuItem(value: 'macos', child: Text('macOS 原生訊息（僅傳送）')),
                      ],
                      onChanged: (v) => setLocal(() => imessageMode = v ?? 'bluebubbles'),
                    ),
                    const SizedBox(height: 8),
                    if (imessageMode == 'bluebubbles') ...[
                      TextField(
                        controller: baseUrlCtrl,
                        decoration: const InputDecoration(labelText: 'BlueBubbles 網址', hintText: 'http://127.0.0.1:1234'),
                      ),
                      const SizedBox(height: 8),
                      TextField(
                        controller: tokenCtrl,
                        obscureText: true,
                        decoration: InputDecoration(
                          labelText: '密碼',
                          hintText: configured ? '留空沿用已保存的加密密碼' : '輸入 BlueBubbles 密碼',
                        ),
                      ),
                      const SizedBox(height: 8),
                    ],
                  ] else ...[
                    TextField(
                      controller: tokenCtrl,
                      obscureText: true,
                      decoration: InputDecoration(
                        labelText: 'Bot Token',
                        hintText: configured ? '留空沿用已保存的加密 Token' : '貼上 Bot Token（加密存於電腦）',
                      ),
                    ),
                    const SizedBox(height: 8),
                  ],
                  TextField(
                    controller: idsCtrl,
                    decoration: InputDecoration(
                      labelText: kind == 'discord' ? '允許的 Channel IDs（逗號分隔）' : '允許的 Chat IDs（逗號分隔）',
                      hintText: kind == 'telegram' ? '例如 123456789' : kind == 'discord' ? '例如 111222333444' : '例如 iMessage;-;+8869...',
                    ),
                  ),
                  if (kind == 'discord') ...[
                    const SizedBox(height: 8),
                    TextField(
                      controller: usersCtrl,
                      decoration: const InputDecoration(labelText: '允許的 User IDs（逗號分隔，設了才收訊息）'),
                    ),
                  ],
                  const SizedBox(height: 12),
                  DropdownButtonFormField<String>(
                    initialValue: accessMode,
                    decoration: const InputDecoration(labelText: '權限模式'),
                    items: const [
                      DropdownMenuItem(value: 'chat', child: Text('純聊天（隔離無工具與私有記憶）')),
                      DropdownMenuItem(value: 'assistant', child: Text('唯讀助理（帶角色／記憶／查進度／/run 任務）')),
                    ],
                    onChanged: (v) => setLocal(() => accessMode = v ?? 'chat'),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    '憑證只會加密保存在電腦的私人憑證目錄，儲存後即時重連，不需手動改 YAML 或重啟 bridge。',
                    style: Theme.of(ctx).textTheme.bodySmall,
                  ),
                ],
              ),
            ),
          ),
          actions: [
            if (configured)
              TextButton(
                onPressed: () => Navigator.pop(ctx, (action: 'clear', config: null)),
                child: const Text('移除設定'),
              ),
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
            FilledButton(
              onPressed: () {
                List<String> split(String s) => s.split(RegExp(r'[\s,]+')).map((e) => e.trim()).where((e) => e.isNotEmpty).toList();
                final cfg = <String, dynamic>{'accessMode': accessMode};
                if (kind == 'telegram') {
                  if (tokenCtrl.text.trim().isNotEmpty) cfg['token'] = tokenCtrl.text.trim();
                  cfg['allowedChatIds'] = split(idsCtrl.text);
                } else if (kind == 'discord') {
                  if (tokenCtrl.text.trim().isNotEmpty) cfg['token'] = tokenCtrl.text.trim();
                  cfg['allowedChannelIds'] = split(idsCtrl.text);
                  cfg['allowedUserIds'] = split(usersCtrl.text);
                } else {
                  cfg['mode'] = imessageMode;
                  cfg['allowedChatIds'] = split(idsCtrl.text);
                  if (imessageMode == 'bluebubbles') {
                    if (baseUrlCtrl.text.trim().isNotEmpty) cfg['baseUrl'] = baseUrlCtrl.text.trim();
                    if (tokenCtrl.text.trim().isNotEmpty) cfg['password'] = tokenCtrl.text.trim();
                  }
                }
                Navigator.pop(ctx, (action: 'save', config: cfg));
              },
              child: const Text('儲存並連線'),
            ),
          ],
        ),
      ),
    );
    for (final c in [tokenCtrl, idsCtrl, usersCtrl, baseUrlCtrl]) {
      c.dispose();
    }
    if (!mounted || result == null) return;
    setState(() => _saving = true);
    await _guard(context, () => widget.api.configureChannel(kind, result.action == 'clear' ? null : result.config));
    if (mounted) {
      setState(() => _saving = false);
      _reload();
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.api,
    builder: (context, _) {
      final api = widget.api;
      final info = api.info;
      final channels = {for (final channel in info?.channels ?? const <CompanionChannel>[]) channel.kind: channel};
      return FutureBuilder<Map<String, dynamic>>(
        future: _details,
        builder: (context, snap) {
          final cfg = (snap.data?['config'] as Map?)?.cast<String, dynamic>() ?? const {};
          return ListView(
            padding: const EdgeInsets.symmetric(vertical: 8),
            children: [
              if (api.loading || _saving) const LinearProgressIndicator(),
              if (api.error != null)
                ListTile(title: const Text('無法更新訊息平台狀態'), subtitle: Text(errorText('${api.error}'))),
              if (info != null && !info.supportsChannels)
                const ListTile(title: Text('這個 bridge 版本尚未提供訊息平台狀態。')),
              for (final (kind, name) in const [('telegram', 'Telegram'), ('discord', 'Discord'), ('imessage', 'iMessage')]) ...[
                Builder(builder: (_) {
                  final itemCfg = (cfg[kind] as Map?)?.cast<String, dynamic>() ?? const {};
                  final access = itemCfg['accessMode'] == 'assistant' ? '唯讀助理模式' : '純聊天模式';
                  final statusText = switch (channels[kind]) {
                    (state: 'ready', :final inbound, :final reactions, kind: _) =>
                      [inbound ? '可收發訊息' : '只能傳送訊息', if (reactions) '支援表情回應', access].join(' · '),
                    (state: 'connecting', inbound: _, reactions: _, kind: _) => '連線中 · $access',
                    (state: 'retrying', inbound: _, reactions: _, kind: _) => '重試連線中 · $access',
                    (state: 'stopped', inbound: _, reactions: _, kind: _) => '已停止',
                    (state: 'unavailable', inbound: _, reactions: _, kind: _) => '無法使用',
                    null when info?.supportsChannels == true => '未設定（點此設定）',
                    _ => '狀態未知',
                  };
                  return ListTile(
                    title: Text(name),
                    subtitle: Text(statusText),
                    trailing: const Icon(Icons.tune_rounded),
                    enabled: !_saving,
                    onTap: () => _edit(kind, name, itemCfg),
                  );
                }),
              ],
              const Padding(
                padding: EdgeInsets.fromLTRB(16, 12, 16, 8),
                child: Text(
                  '小提示：啟用「唯讀助理模式」後，可在 Telegram／Discord／iMessage 直接查詢記憶、排程、工單與 CPA 額度，並用 /tasks 與 /run <任務名稱> 安全觸發已核准的任務。',
                  style: TextStyle(fontSize: 12.5),
                ),
              ),
              ListTile(
                leading: const Icon(Icons.refresh),
                title: const Text('重新整理'),
                enabled: !api.loading && !_saving,
                onTap: _reload,
              ),
            ],
          );
        },
      );
    },
  );
}

Future<T?> _guard<T>(BuildContext context, Future<T> Function() run) async {
  try {
    return await run();
  } catch (e) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(errorText('$e'))));
    return null;
  }
}

// ───────────────────────────── memory ─────────────────────────────

const _memoryTypes = {'user': '關於你', 'feedback': '做事方式', 'project': '進行中', 'reference': '資料位置', 'event': '日程'};

class _MemoryTab extends StatefulWidget {
  const _MemoryTab({required this.api});
  final CompanionApi api;

  @override
  State<_MemoryTab> createState() => _MemoryTabState();
}

class _MemoryTabState extends State<_MemoryTab> {
  Future<CompanionMemories>? _load;

  @override
  void initState() {
    super.initState();
    _load = widget.api.memories();
  }

  void _reload() {
    if (!mounted) return;
    setState(() {
      _load = widget.api.memories();
    });
  }

  Future<void> _review(MemoryProposal p, String profile) async {
    String? current;
    if (p.op == 'profile') {
      current = profile;
    } else if (p.replacing) {
      current = (await _guard(context, () => widget.api.readMemory(p.name)))?.body;
    }
    if (!mounted) return;
    final input = p.input;
    final accept = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(p.action),
        content: SingleChildScrollView(
          child: SelectableText([
            p.name,
            '${p.automatic ? '對話後整理' : '夥伴提議'} · ${p.source}',
            if (p.replacing) '目前內容\n${current ?? '無法讀取'}',
            if (input != null) ...[
              '${_memoryTypes[input['type']] ?? input['type'] ?? '記憶'} · ${input['description']}',
              if (input['scope'] == 'session') '僅限來源對話使用',
              if (input['when'] != null) '日期 ${input['when']}',
              '建議內容\n${input['body']}',
            ],
            if (p.op == 'profile') '建議內容\n${p.json['text']}',
            if (p.op == 'delete') '忘記後可在 30 天內復原。',
          ].join('\n\n')),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('稍後')),
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('捨棄')),
          FilledButton(
            onPressed: p.replacing && current == null ? null : () => Navigator.pop(ctx, true),
            child: Text(p.op == 'delete' ? '確認忘記' : '接受'),
          ),
        ],
      ),
    );
    if (accept == null || !mounted) return;
    await _guard(context, () => widget.api.reviewMemory(p.id, accept));
    _reload();
  }

  Future<void> _editProfile(String current) async {
    final text = await _textDialog(context, title: '核心檔案', initial: current, hint: '名字、學校／工作、語言、時區、重要偏好…', lines: 10);
    if (text == null || !mounted) return;
    await _guard(context, () => widget.api.setProfile(text));
    _reload();
  }

  Future<void> _history(String name) async {
    final data = await _guard(context, () => widget.api.memoryHistory(name));
    if (data == null || !mounted) return;
    final versions = (data['revisions'] as List).whereType<Map<String, dynamic>>().toList().reversed;
    const origins = {
      'legacy': '既有檔案', 'external': '外部編輯', 'app': '手動編輯', 'tool': '夥伴提議',
      'extraction': '對話後整理', 'restore': '復原', 'delete': '忘記',
    };
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('版本紀錄'),
        content: SizedBox(
          width: 440,
          child: ListView(shrinkWrap: true, children: [
            SelectableText('ID · ${data['memoryId']}', style: Theme.of(ctx).textTheme.bodySmall),
            for (final v in versions)
              ExpansionTile(
                tilePadding: EdgeInsets.zero,
                title: Text('v${v['revision']} · ${origins[v['origin']] ?? v['origin']}'),
                subtitle: Text('${DateTime.parse(v['at'] as String).toLocal()}'.split('.').first),
                children: [
                  Align(alignment: Alignment.centerLeft, child: SelectableText([
                    if (v['source'] != null) '來源：${v['source']}',
                    if (v['runId'] != null) 'Run：${v['runId']}',
                    if (v['sessionId'] != null) '僅限對話：${v['sessionId']}',
                    if (v['description'] != null) '${_memoryTypes[v['type']] ?? ''} · ${v['description']}',
                    if (v['when'] != null) '日期：${v['when']}',
                    if (v['origin'] != 'delete') '\n${v['body']}',
                  ].join('\n'))),
                  if (widget.api.client.supportsRunActivity && v['runId'] is String && v['source'] is String && (v['source'] as String).contains(':'))
                    TextButton(onPressed: () { Navigator.pop(ctx); context.push(runRoute(session: v['source'], run: v['runId'])); }, child: const Text('查看來源回合')),
                  const SizedBox(height: 12),
                ],
              ),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('關閉'))],
      ),
    );
  }

  Future<void> _open(CompanionMemory m) async {
    final read = await _guard(context, () => widget.api.readMemory(m.name));
    if (read == null || !mounted) return;
    final action = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(m.description.isEmpty ? m.name : m.description),
        content: SingleChildScrollView(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            Text('${_memoryTypes[m.type] ?? m.type}${m.when != null ? ' · ${m.when}' : ''} · ${m.name}', style: TextStyle(fontSize: 12, color: Theme.of(ctx).colorScheme.outline)),
            const SizedBox(height: 10),
            SelectableText(read.body),
          ]),
        ),
        actions: [
          if (read.entry.json['revision'] != null)
            TextButton(onPressed: () => Navigator.pop(ctx, 'history'), child: const Text('版本紀錄')),
          TextButton(onPressed: () => Navigator.pop(ctx, 'delete'), child: const Text('忘記')),
          TextButton(onPressed: () => Navigator.pop(ctx, 'edit'), child: const Text('編輯')),
          FilledButton(onPressed: () => Navigator.pop(ctx), child: const Text('關閉')),
        ],
      ),
    );
    if (!mounted) return;
    if (action == 'history') {
      await _history(m.name);
    } else if (action == 'delete') {
      await _guard(context, () => widget.api.deleteMemory(m.name));
      _reload();
    } else if (action == 'edit') {
      await _editMemory(m, read.body);
    }
  }

  Future<void> _editMemory(CompanionMemory? m, String body) async {
    final result = await showDialog<Map<String, String>>(context: context, builder: (_) => _MemoryDialog(memory: m, body: body));
    if (result == null || !mounted) return;
    await _guard(context, () => widget.api.writeMemory(
          name: result['name']!, description: result['description']!, type: result['type']!, body: result['body']!,
          when: (result['when'] ?? '').isEmpty ? null : result['when']));
    _reload();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      floatingActionButton: FloatingActionButton.small(tooltip: '新增記憶', onPressed: () => _editMemory(null, ''), child: const Icon(Icons.add_rounded)),
      body: FutureBuilder(
        future: _load,
        builder: (context, snap) {
          if (snap.hasError) return Center(child: Text(errorText('${snap.error!}')));
          final data = snap.data;
          if (data == null) return const Center(child: CircularProgressIndicator());
          return RefreshIndicator(
            onRefresh: () async {
              _reload();
              await _load;
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(12, 12, 12, 88),
              children: [
                if (data.usage case final usage?)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                    child: Text('今日記憶整理 · ${usage['calls']} / ${usage['limit']} 次', style: Theme.of(context).textTheme.bodySmall),
                  ),
                for (final p in data.proposals)
                  ListTile(
                    leading: const Icon(Icons.rate_review_outlined),
                    title: Text('待審核 · ${p.action}'),
                    subtitle: Text(p.name),
                    trailing: const Icon(Icons.chevron_right),
                    onTap: () => _review(p, data.profile),
                  ),
                if (data.deleted.isNotEmpty)
                  ExpansionTile(
                    leading: const Icon(Icons.delete_outline),
                    title: const Text('最近忘記的記憶（保留 30 天）'),
                    children: [
                      for (final d in data.deleted)
                        ListTile(
                          title: Text(d.name),
                          subtitle: Text(_short(d.deletedAt)),
                          trailing: TextButton(
                            onPressed: () async {
                              await _guard(context, () => widget.api.restoreMemory(d.id));
                              _reload();
                            },
                            child: const Text('復原'),
                          ),
                        ),
                    ],
                  ),
                Card(
                  child: ListTile(
                    leading: const Icon(Icons.badge_outlined),
                    title: const Text('核心檔案'),
                    subtitle: Text(data.profile.isEmpty ? '點一下填寫你的偏好' : data.profile, maxLines: 4, overflow: TextOverflow.ellipsis),
                    trailing: !data.hasProfileHistory ? null : IconButton(
                      tooltip: '核心檔案版本紀錄', icon: const Icon(Icons.history), onPressed: () => _history('profile'),
                    ),
                    onTap: () => _editProfile(data.profile),
                  ),
                ),
                const SizedBox(height: 8),
                if (data.memories.isEmpty)
                  Padding(
                    padding: const EdgeInsets.all(24),
                    child: Text('還沒有記憶。可以手動新增，或在聊天時說「記住…」後，來這裡審核。', textAlign: TextAlign.center, style: TextStyle(color: scheme.outline)),
                  ),
                for (final m in data.memories)
                  ListTile(
                    leading: Icon(switch (m.type) {
                      'event' => Icons.event_outlined,
                      'feedback' => Icons.rule_rounded,
                      'project' => Icons.work_outline_rounded,
                      'reference' => Icons.bookmark_outline_rounded,
                      _ => Icons.person_outline_rounded,
                    }),
                    title: Text(m.description.isEmpty ? m.name : m.description),
                    subtitle: Text([
                      _memoryTypes[m.type] ?? m.type,
                      if (m.when != null) m.when!,
                      if (m.json['scope'] == 'session') '僅限來源對話',
                      if (m.json['revision'] != null) 'v${m.json['revision']}',
                    ].join(' · ')),
                    onTap: () => _open(m),
                  ),
              ],
            ),
          );
        },
      ),
    );
  }
}

class _MemoryDialog extends StatefulWidget {
  const _MemoryDialog({this.memory, required this.body});
  final CompanionMemory? memory;
  final String body;

  @override
  State<_MemoryDialog> createState() => _MemoryDialogState();
}

class _MemoryDialogState extends State<_MemoryDialog> {
  late final _description = TextEditingController(text: widget.memory?.description ?? '');
  late final _body = TextEditingController(text: widget.body);
  late final _when = TextEditingController(text: widget.memory?.when ?? '');
  late String _type = widget.memory?.type ?? 'user';

  @override
  void dispose() {
    _description.dispose();
    _body.dispose();
    _when.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: Text(widget.memory == null ? '新增記憶' : '編輯記憶'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            TextField(controller: _description, decoration: const InputDecoration(labelText: '一句話描述')),
            const SizedBox(height: 8),
            DropdownButtonFormField<String>(
              initialValue: _type,
              decoration: const InputDecoration(labelText: '類型'),
              items: [for (final e in _memoryTypes.entries) DropdownMenuItem(value: e.key, child: Text(e.value))],
              onChanged: (v) => setState(() => _type = v ?? 'user'),
            ),
            if (_type == 'event') ...[
              const SizedBox(height: 8),
              TextField(controller: _when, decoration: const InputDecoration(labelText: '日期（YYYY-MM-DD）')),
            ],
            const SizedBox(height: 8),
            TextField(controller: _body, minLines: 3, maxLines: 8, decoration: const InputDecoration(labelText: '內容')),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
          FilledButton(
            onPressed: () {
              if (_body.text.trim().isEmpty) return;
              final description = _description.text.trim();
              Navigator.pop(context, {
                'name': widget.memory?.name ?? _slug(description.isEmpty ? _body.text : description),
                'description': description,
                'type': _type,
                'body': _body.text.trim(),
                'when': _when.text.trim(),
              });
            },
            child: const Text('儲存'),
          ),
        ],
      );

  String _slug(String text) {
    final ascii = text.toLowerCase().replaceAll(RegExp(r'[^a-z0-9]+'), '-').replaceAll(RegExp(r'^-+|-+$'), '');
    final base = ascii.isEmpty ? 'note' : (ascii.length > 40 ? ascii.substring(0, 40) : ascii);
    return '$base-${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}';
  }
}

Future<String?> _textDialog(BuildContext context, {required String title, String initial = '', String? hint, int lines = 1}) {
  final controller = TextEditingController(text: initial);
  return showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: TextField(controller: controller, autofocus: true, minLines: lines, maxLines: lines > 1 ? lines + 4 : 1, decoration: InputDecoration(hintText: hint)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
        FilledButton(onPressed: () => Navigator.pop(ctx, controller.text), child: const Text('儲存')),
      ],
    ),
  ).whenComplete(controller.dispose);
}

// ───────────────────────────── schedules ─────────────────────────────

class _SchedulesTab extends StatefulWidget {
  const _SchedulesTab({required this.api});
  final CompanionApi api;

  @override
  State<_SchedulesTab> createState() => _SchedulesTabState();
}

class _SchedulesTabState extends State<_SchedulesTab> {
  Future<List<CompanionSchedule>>? _load;

  @override
  void initState() {
    super.initState();
    _load = widget.api.schedules();
  }

  void _reload() {
    if (!mounted) return;
    setState(() {
      _load = widget.api.schedules();
    });
  }

  Future<void> _review(CompanionSchedule s) async {
    final approved = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('審核夥伴排程'),
        content: SingleChildScrollView(
          child: SelectableText([
            s.label,
            if (s.kind == 'once') '${s.when}（本地時間，${s.json['at']}）' else '${s.when}（電腦時間）',
            '對話 · ${s.json['sessionId'] ?? '夥伴主對話'}',
            s.silentAllowed ? '可保持安靜，遵守勿擾時段' : '將傳送提醒',
            '喚醒後只能查時間、記憶和排程。每次執行都會使用模型額度。',
            '完整指示\n${s.prompt}',
          ].join('\n\n')),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('稍後')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('批准並啟用')),
        ],
      ),
    );
    if (approved != true || !mounted) return;
    await _guard(context, () => widget.api.approveSchedule(s.id, s.reviewId!));
    _reload();
  }

  Future<void> _toggle(CompanionSchedule s, bool on) async {
    if (s.builtin != null) {
      await _guard(context, () => widget.api.configure({s.builtin == 'briefing' ? 'briefing' : 'checkins': {'enabled': on}}));
    } else {
      await _guard(context, () => widget.api.enableSchedule(s.id, on));
    }
    _reload();
  }

  Future<void> _edit(CompanionSchedule? s) async {
    if (s?.builtin != null) {
      DefaultTabController.of(context).animateTo(3);
      return;
    }
    final result = await showDialog<Map<String, dynamic>>(context: context, builder: (_) => _ScheduleDialog(schedule: s));
    if (result == null || !mounted) return;
    await _guard(context, () => widget.api.upsertSchedule({...result, 'id': ?s?.id}));
    _reload();
  }

  Future<void> _menu(CompanionSchedule s, String action) async {
    switch (action) {
      case 'history':
        await context.push('/companion/manage?tab=activity&schedule=${Uri.encodeQueryComponent(s.id)}');
      case 'run':
        final result = await _guard(context, () => widget.api.runSchedule(s.id));
        if (mounted && result != null) {
          final message = switch (result) {'busy' => '對話忙碌，已略過', 'queued' => '已排隊', _ => '已喚醒夥伴'};
          ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
        }
      case 'edit':
        await _edit(s);
      case 'delete':
        await _guard(context, () => widget.api.deleteSchedule(s.id));
    }
    _reload();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      floatingActionButton: FloatingActionButton.small(tooltip: '新增排程', onPressed: () => _edit(null), child: const Icon(Icons.add_alarm_rounded)),
      body: FutureBuilder(
        future: _load,
        builder: (context, snap) {
          if (snap.hasError) return Center(child: Text(errorText('${snap.error!}')));
          final list = snap.data;
          if (list == null) return const Center(child: CircularProgressIndicator());
          final sorted = [...list]..sort((a, b) {
              if (a.needsReview != b.needsReview) return a.needsReview ? -1 : 1;
              if ((a.builtin != null) != (b.builtin != null)) return a.builtin != null ? -1 : 1;
              return (a.nextRun ?? DateTime(9999)).compareTo(b.nextRun ?? DateTime(9999));
            });
          return RefreshIndicator(
            onRefresh: () async {
              _reload();
              await _load;
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(8, 8, 8, 88),
              children: [
                if (sorted.isEmpty)
                  Padding(
                    padding: const EdgeInsets.all(24),
                    child: Text('還沒有排程。跟夥伴說「明天 8 點提醒我…」就會出現在這裡。', textAlign: TextAlign.center, style: TextStyle(color: scheme.outline)),
                  ),
                for (final s in sorted)
                  ListTile(
                    leading: Icon(s.builtin == 'briefing'
                        ? Icons.wb_sunny_outlined
                        : s.builtin == 'checkin'
                        ? Icons.favorite_border_rounded
                        : s.createdBy == 'companion'
                        ? Icons.smart_toy_outlined
                        : Icons.alarm_rounded),
                    title: Text(s.label),
                    subtitle: Text([
                      s.when,
                      if (s.enabled && s.nextRun != null) '下次 ${_short(s.nextRun!)}',
                      if (s.lastStatus != null) '上次：${_status[s.lastStatus] ?? s.lastStatus}',
                    ].join(' · ')),
                    onTap: () => s.needsReview ? _review(s) : _edit(s),
                    trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                      if (s.needsReview)
                        TextButton(onPressed: () => _review(s), child: const Text('待審核'))
                      else
                        Switch(value: s.enabled, onChanged: (v) => _toggle(s, v)),
                      PopupMenuButton<String>(
                        onSelected: (v) => _menu(s, v),
                        itemBuilder: (_) => [
                          if (s.needsReview) const PopupMenuItem(value: 'edit', child: Text('編輯')),
                          if (!s.needsReview) const PopupMenuItem(value: 'history', child: Text('執行紀錄')),
                          if (!s.needsReview) const PopupMenuItem(value: 'run', child: Text('立即執行')),
                          if (s.builtin == null) const PopupMenuItem(value: 'delete', child: Text('刪除')),
                        ],
                      ),
                    ]),
                  ),
              ],
            ),
          );
        },
      ),
    );
  }
}

const _status = {'ok': '完成', 'silent': '沒什麼要說', 'skipped': '略過', 'failed': '失敗', 'queued': '排隊中', 'missed': '錯過'};

String _short(DateTime d) {
  final now = DateTime.now();
  final hm = '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
  if (d.year == now.year && d.month == now.month && d.day == now.day) return '今天 $hm';
  final tomorrow = now.add(const Duration(days: 1));
  if (d.year == tomorrow.year && d.month == tomorrow.month && d.day == tomorrow.day) return '明天 $hm';
  return '${d.month}/${d.day} $hm';
}

class _ScheduleDialog extends StatefulWidget {
  const _ScheduleDialog({this.schedule});
  final CompanionSchedule? schedule;

  @override
  State<_ScheduleDialog> createState() => _ScheduleDialogState();
}

const _safeWakeupTools = <String, String>{
  'mcp__codeaw__get_cpa_quota': 'CPA 額度',
  'mcp__codeaw__list_conversations': '對話清單',
  'mcp__codeaw__follow_conversation': '讀取對話',
  'git_pr_workflow': 'Git/PR 唯讀',
  'board_ticket': '工單唯讀',
  'read_file': '讀取檔案',
  'search_web': '網頁搜尋',
  'fetch_url': '抓取網頁',
};

class _ScheduleDialogState extends State<_ScheduleDialog> {
  late final _label = TextEditingController(text: widget.schedule?.label ?? '');
  late final _prompt = TextEditingController(text: widget.schedule?.prompt ?? '');
  late String _kind = widget.schedule?.kind ?? 'once';
  late final _cron = TextEditingController(text: widget.schedule?.json['cron'] as String?);
  late TimeOfDay _time = _parseTime(widget.schedule?.json['time'] as String?) ?? const TimeOfDay(hour: 8, minute: 0);
  late DateTime _at = DateTime.tryParse(widget.schedule?.json['at'] as String? ?? '')?.toLocal() ?? DateTime.now().add(const Duration(hours: 1));
  late final Set<int> _days = {...((widget.schedule?.json['days'] as List?) ?? const [1, 2, 3, 4, 5]).map((d) => (d as num).toInt())};
  late final _every = TextEditingController(text: '${widget.schedule?.json['everyMinutes'] ?? 60}');
  late final Set<String> _allowedTools = {...(widget.schedule?.allowedTools ?? const <String>[])};

  static TimeOfDay? _parseTime(String? v) {
    final m = RegExp(r'^(\d\d):(\d\d)$').firstMatch(v ?? '');
    return m == null ? null : TimeOfDay(hour: int.parse(m[1]!), minute: int.parse(m[2]!));
  }

  String get _hm => '${_time.hour.toString().padLeft(2, '0')}:${_time.minute.toString().padLeft(2, '0')}';

  @override
  void dispose() {
    _label.dispose();
    _prompt.dispose();
    _every.dispose();
    _cron.dispose();
    super.dispose();
  }

  Future<void> _pickTime() async {
    final t = await showTimePicker(context: context, initialTime: _time);
    if (t != null) setState(() => _time = t);
  }

  Future<void> _pickDateTime() async {
    final today = DateTime.now();
    final last = today.add(const Duration(days: 730));
    final d = await showDatePicker(
      context: context,
      initialDate: _at.isBefore(today) ? today : _at,
      firstDate: today,
      lastDate: _at.isAfter(last) ? _at : last,
    );
    if (d == null || !mounted) return;
    final t = await showTimePicker(context: context, initialTime: TimeOfDay.fromDateTime(_at));
    if (t == null) return;
    setState(() => _at = DateTime(d.year, d.month, d.day, t.hour, t.minute));
  }

  @override
  Widget build(BuildContext context) {
    const days = ['日', '一', '二', '三', '四', '五', '六'];
    return AlertDialog(
      title: Text(widget.schedule == null ? '新增排程' : '編輯排程'),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          TextField(controller: _label, decoration: const InputDecoration(labelText: '名稱', hintText: '喝水提醒')),
          const SizedBox(height: 8),
          TextField(controller: _prompt, minLines: 2, maxLines: 5, decoration: const InputDecoration(labelText: '到時候要夥伴做什麼', hintText: '提醒我喝水，順便問我今天進度')),
          const SizedBox(height: 12),
          SegmentedButton<String>(
            segments: const [
              ButtonSegment(value: 'once', label: Text('一次')),
              ButtonSegment(value: 'daily', label: Text('每天')),
              ButtonSegment(value: 'weekly', label: Text('每週')),
              ButtonSegment(value: 'interval', label: Text('間隔')),
              ButtonSegment(value: 'cron', label: Text('Cron')),
            ],
            selected: {_kind},
            onSelectionChanged: (v) => setState(() => _kind = v.first),
          ),
          const SizedBox(height: 8),
          if (_kind == 'cron')
            TextField(controller: _cron, decoration: const InputDecoration(labelText: 'Cron（分 時 日 月 星期）', hintText: '30 8 * * 1-5')),
          if (_kind == 'once')
            ListTile(contentPadding: EdgeInsets.zero, leading: const Icon(Icons.event_rounded), title: Text('${_at.month}/${_at.day} ${_at.hour.toString().padLeft(2, '0')}:${_at.minute.toString().padLeft(2, '0')}'), onTap: _pickDateTime),
          if (_kind == 'daily' || _kind == 'weekly')
            ListTile(contentPadding: EdgeInsets.zero, leading: const Icon(Icons.schedule_rounded), title: Text(_hm), onTap: _pickTime),
          if (_kind == 'weekly')
            Wrap(spacing: 4, children: [
              for (var i = 0; i < 7; i++)
                FilterChip(label: Text(days[i]), selected: _days.contains(i), onSelected: (v) => setState(() => v ? _days.add(i) : _days.remove(i))),
            ]),
          if (_kind == 'interval') TextField(controller: _every, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: '每幾分鐘（至少 5）')),
          const SizedBox(height: 12),
          Text('喚醒時允許的唯讀工具', style: Theme.of(context).textTheme.labelMedium),
          const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              for (final e in _safeWakeupTools.entries)
                FilterChip(
                  label: Text(e.value, style: const TextStyle(fontSize: 12)),
                  selected: _allowedTools.contains(e.key),
                  onSelected: (v) => setState(() => v ? _allowedTools.add(e.key) : _allowedTools.remove(e.key)),
                ),
            ],
          ),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
        FilledButton(
          onPressed: () {
            final label = _label.text.trim();
            final prompt = _prompt.text.trim().isEmpty ? label : _prompt.text.trim();
            if (label.isEmpty) return;
            Navigator.pop(context, {
              'label': label,
              'prompt': prompt,
              'kind': _kind,
              if (_kind == 'once') 'at': _at.toUtc().toIso8601String(),
              if (_kind == 'daily' || _kind == 'weekly') 'time': _hm,
              if (_kind == 'weekly') 'days': (_days.toList()..sort()),
              if (_kind == 'cron') 'cron': _cron.text.trim(),
              if (_kind == 'interval') ...{
                'everyMinutes': int.tryParse(_every.text) ?? 60,
                'from': ?widget.schedule?.json['from'],
                'to': ?widget.schedule?.json['to'],
              },
              'allowedTools': _allowedTools.toList(),
            });
          },
          child: const Text('儲存'),
        ),
      ],
    );
  }
}

// ───────────────────────────── activity ─────────────────────────────

class _ActivityTab extends StatefulWidget {
  const _ActivityTab({required this.api, this.schedule});
  final String? schedule;
  final CompanionApi api;

  @override
  State<_ActivityTab> createState() => _ActivityTabState();
}

class _ActivityTabState extends State<_ActivityTab> {
  Future<List<CompanionActivity>>? _load;

  @override
  void initState() {
    super.initState();
    _load = widget.api.activity();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return FutureBuilder(
      future: _load,
      builder: (context, snap) {
        if (snap.hasError) return Center(child: Text(errorText('${snap.error!}')));
        final list = snap.data?.where((a) => widget.schedule == null || a.json['scheduleId'] == widget.schedule).toList();
        if (list == null) return const Center(child: CircularProgressIndicator());
        return RefreshIndicator(
          onRefresh: () async {
            setState(() {
              _load = widget.api.activity();
            });
            await _load;
          },
          child: ListView(
            padding: const EdgeInsets.all(8),
            children: [
              if (widget.api.client.supportsRunActivity && widget.schedule == null)
                ListTile(leading: const Icon(Icons.history_rounded), title: const Text('所有執行紀錄'), trailing: const Icon(Icons.chevron_right), onTap: () => context.push('/runs')),
              if (list.isEmpty)
                Padding(padding: const EdgeInsets.all(24), child: Text('排程執行後會記在這裡。', textAlign: TextAlign.center, style: TextStyle(color: scheme.outline))),
              for (final a in list)
                ListTile(
                  leading: Icon(switch (a.status) {
                    'ok' => Icons.check_circle_outline_rounded,
                    'silent' => Icons.nightlight_outlined,
                    'failed' => Icons.error_outline_rounded,
                    'queued' => Icons.schedule_rounded,
                    _ => Icons.remove_circle_outline_rounded,
                  }, color: a.status == 'failed' ? scheme.error : null),
                  title: Text(a.label),
                  subtitle: Text([if (a.at != null) _short(a.at!), _status[a.status] ?? a.status, if (a.note != null) a.note!].join(' · ')),
                  onTap: a.sessionId == null ? null : widget.api.client.supportsRunActivity && a.json['promptId'] is String
                      ? () => context.push(runRoute(session: a.sessionId, prompt: a.json['promptId']))
                      : a.status == 'silent' ? null : () => context.push(sessionRoute(a.sessionId!)),
                ),
            ],
          ),
        );
      },
    );
  }
}

// ───────────────────────────── settings ─────────────────────────────

class CompanionSettingsForm extends StatefulWidget {
  const CompanionSettingsForm({super.key, required this.api});
  final CompanionApi api;

  @override
  State<CompanionSettingsForm> createState() => _CompanionSettingsFormState();
}

class _CompanionSettingsFormState extends State<CompanionSettingsForm> {
  final _name = TextEditingController();
  CompanionInfo? _personaBase;
  final _personality = TextEditingController();
  final _language = TextEditingController();
  CompanionProviderDraft? _provider;
  String _effort = 'medium';
  bool _fast = false;
  bool _orchestratorMode = false;
  bool _autoApproveMemory = false;
  Map<String, bool> _toolGroups = {'scripts': true, 'creative': true, 'web': true, 'orchestrator': true};
  String? _personaPreset;
  String _mode = 'ask';
  String? _pet;
  String? _savedPet;
  AvatarDraft? _portrait;
  bool _briefing = true;
  String _briefingTime = '07:30';
  bool _checkins = true;
  double _every = 3;
  bool _quiet = false;
  String _quietFrom = '23:00';
  String _quietTo = '07:00';
  bool _importClaude = false;
  Set<String> _disabled = {};
  bool _enabled = true;
  bool _loaded = false;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    unawaited(widget.api.refresh().then((info) {
      if (info != null && mounted) setState(() => _fill(info));
    }));
    if (widget.api.info case final info?) _fill(info);
  }

  void _fill(CompanionInfo info) {
    _loaded = true;
    _enabled = info.enabled;
    _personaBase = info;
    _name.text = info.name;
    _personality.text = info.personality;
    _language.text = info.language;
    _provider ??= CompanionProviderDraft(info);
    _effort = info.effort;
    _fast = info.fast;
    _orchestratorMode = info.orchestratorMode;
    _autoApproveMemory = info.autoApproveMemory;
    _toolGroups = Map<String, bool>.from(info.toolGroups);
    _personaPreset = info.personaPreset;
    _mode = info.mode;
    _savedPet = info.petId;
    if (_portrait == null) _pet = info.petId;
    _briefing = info.briefing['enabled'] != false;
    _briefingTime = info.briefing['time'] as String? ?? '07:30';
    _checkins = info.checkins['enabled'] != false;
    _every = ((info.checkins['everyHours'] as num?) ?? 3).toDouble();
    _quiet = info.quietHours != null;
    _quietFrom = info.quietHours?['from'] as String? ?? '23:00';
    _quietTo = info.quietHours?['to'] as String? ?? '07:00';
    _importClaude = info.importClaudeMcp;
    _disabled = info.disabledMcpServers.toSet();
  }

  @override
  void dispose() {
    _provider?.dispose();
    for (final c in [_name, _personality, _language]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _editPersona() async {
    final base = _personaBase!;
    final updated = await openPersonaFiles(context, widget.api, base, draft: {
      'name': _name.text, 'personality': _personality.text, 'language': _language.text,
    });
    if (!mounted || updated == null) return;
    // Saving one document must not submit or reset unrelated form drafts.
    setState(() {
      if (updated.name != base.name) _name.text = updated.name;
      if (updated.personality != base.personality) _personality.text = updated.personality;
      if (updated.language != base.language) _language.text = updated.language;
      _personaBase = updated;
    });
  }

  Future<void> _pickClock(String current, ValueChanged<String> set) async {
    final parts = current.split(':');
    final t = await showTimePicker(context: context, initialTime: TimeOfDay(hour: int.tryParse(parts[0]) ?? 7, minute: int.tryParse(parts.elementAtOrNull(1) ?? '') ?? 0));
    if (t != null) setState(() => set('${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}'));
  }

  Future<void> _save() async {
    final previous = _savedPet;
    final replacing = isSavedAnimation(previous) && (_pet != previous || _portrait != null);
    if (replacing) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('取代已儲存的動畫？'),
          content: const Text('儲存後，電腦會刪除這份舊動畫。如需保留，請先匯出 PNG 圖集。'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
            TextButton(
              onPressed: () => showFileExport(ctx, path: 'codeaw-animation.png', companionPetId: previous),
              child: const Text('先匯出'),
            ),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('取代並儲存')),
          ],
        ),
      );
      if (!mounted || confirmed != true) return;
    }
    setState(() => _saving = true);
    final ok = await _guard(context, () => widget.api.configure({
          if (replacing) 'replaceAnimationId': previous,
          'enabled': _enabled,
          if (_portrait case final draft?) draft.setting: draft.toJson(),
          'personaRevision': ?_personaBase?.personaRevision,
          'persona': {'name': _name.text.trim(), 'personality': _personality.text.trim(), 'language': _language.text.trim(), 'petId': _pet},
          ..._provider!.settings(),
          'effort': _effort,
          'fast': _fast,
          if (_personaBase?.supportsWorkflowSettings == true) ...{
            'orchestratorMode': _orchestratorMode,
            'autoApproveMemory': _autoApproveMemory,
            if (_personaPreset != _personaBase?.personaPreset) 'personaPreset': _personaPreset,
          },
          if (_personaBase?.supportsToolGroups == true) 'toolGroups': _toolGroups,
          'mode': _mode,
          'briefing': {'enabled': _briefing, 'time': _briefingTime},
          'checkins': {'enabled': _checkins, 'everyHours': _every.round()},
          'quietHours': _quiet ? {'from': _quietFrom, 'to': _quietTo} : null,
          'importClaudeMcp': _importClaude,
          'disabledMcpServers': _disabled.toList(),
        }));
    if (!mounted) return;
    setState(() => _saving = false);
    if (ok != null) {
      _provider!.dispose();
      _provider = CompanionProviderDraft(ok);
      setState(() {
        _portrait = null;
        _savedPet = _pet = ok.petId;
        _personaBase = ok;
        _orchestratorMode = ok.orchestratorMode;
        _autoApproveMemory = ok.autoApproveMemory;
        _toolGroups = Map<String, bool>.from(ok.toolGroups);
        _personaPreset = ok.personaPreset;
      });
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已儲存')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final info = widget.api.info;
    if (!_loaded) return const Center(child: CircularProgressIndicator());
    final scheme = Theme.of(context).colorScheme;
    Widget section(String title) => Padding(
          padding: const EdgeInsets.fromLTRB(4, 20, 4, 6),
          child: Text(title, style: TextStyle(fontWeight: FontWeight.w600, color: scheme.primary)),
        );
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
      children: [
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('啟用夥伴'), value: _enabled, onChanged: (v) => setState(() => _enabled = v)),
        if (_personaBase?.supportsWorkflowSettings == true) ...[
          section('Orchestrator 工作流程'),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('Orchestrator 模式'),
            subtitle: const Text('使用任務、收件匣、協作者與 Pull Request 工具。'),
            value: _orchestratorMode,
            onChanged: _saving ? null : (v) => setState(() => _orchestratorMode = v),
          ),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('自動儲存記憶'),
            subtitle: const Text('允許符合條件的對話直接儲存記憶；其他變更仍需審核。'),
            value: _autoApproveMemory,
            onChanged: _saving ? null : (v) => setState(() => _autoApproveMemory = v),
          ),
        ],
        if (_personaBase?.supportsToolGroups == true) ...[
          section('工具模組（關閉不用的可節省 Context）'),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('腳本與資料工具'),
            subtitle: const Text('python、node、data_script'),
            value: _toolGroups['scripts'] != false,
            onChanged: _saving ? null : (v) => setState(() => _toolGroups['scripts'] = v),
          ),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('頭像與動作工具'),
            subtitle: const Text('即時姿勢、動作播放、頭像與動畫草稿'),
            value: _toolGroups['creative'] != false,
            onChanged: _saving ? null : (v) => setState(() => _toolGroups['creative'] = v),
          ),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('網頁搜尋與抓取'),
            subtitle: const Text('search_web、fetch_url'),
            value: _toolGroups['web'] != false,
            onChanged: _saving ? null : (v) => setState(() => _toolGroups['web'] = v),
          ),
        ],
        section('角色'),
        if (_personaBase?.personaRevision != null)
          ListenableBuilder(
            listenable: widget.api,
            builder: (_, _) {
              final latest = widget.api.info;
              if (latest != null && latest.personaRevision != _personaBase?.personaRevision) {
                return ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('角色檔案已變更'),
                  subtitle: const Text('重新載入會取代這裡未儲存的角色文字，不影響其他設定。'),
                  trailing: TextButton(
                    onPressed: _saving ? null : () => setState(() {
                      _personaBase = latest;
                      _name.text = latest.name;
                      _personality.text = latest.personality;
                      _language.text = latest.language;
                      _personaPreset = latest.personaPreset;
                    }),
                    child: const Text('重新載入'),
                  ),
                );
              }
              return ListTile(
                contentPadding: EdgeInsets.zero,
                leading: const Icon(Icons.description_outlined),
                title: const Text('角色檔案'),
                subtitle: const Text('IDENTITY.md、SOUL.md、STYLE.md'),
                trailing: const Icon(Icons.chevron_right_rounded),
                onTap: _saving ? null : _editPersona,
              );
            },
          ),
        IgnorePointer(
          ignoring: _saving,
          child: PortraitEditor(
            api: widget.api, name: _name, personality: _personality, petId: _pet, draft: _portrait,
            personaPreset: _personaPreset,
            onPresetChanged: (preset) => setState(() => _personaPreset = preset),
            onChanged: (id, image) => setState(() { _pet = id; _portrait = image; }),
          ),
        ),
        const SizedBox(height: 8),
        TextField(controller: _name, decoration: const InputDecoration(labelText: '名字')),
        const SizedBox(height: 8),
        TextField(controller: _personality, minLines: 2, maxLines: 6, decoration: const InputDecoration(labelText: '個性')),
        const SizedBox(height: 8),
        TextField(controller: _language, decoration: const InputDecoration(labelText: '語言')),
        section('模型'),
        CompanionProviderFields(key: ObjectKey(_provider), api: widget.api, draft: _provider!),
        const SizedBox(height: 8),
        DropdownButtonFormField<String>(
          initialValue: _effort,
          decoration: const InputDecoration(labelText: '推理強度'),
          items: [for (final e in const ['default', 'low', 'medium', 'high', 'xhigh', 'max']) DropdownMenuItem(value: e, child: Text(e == 'default' ? '模型預設' : e))],
          onChanged: (v) => setState(() => _effort = v ?? 'medium'),
        ),
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('快速模式'), subtitle: const Text('要求優先處理（service_tier: priority）'), value: _fast, onChanged: (v) => setState(() => _fast = v)),
        section('新對話的預設權限'),
        SegmentedButton<String>(
          segments: const [ButtonSegment(value: 'full', label: Text('完全自主')), ButtonSegment(value: 'ask', label: Text('先問我'))],
          selected: {_mode},
          onSelectionChanged: (v) => setState(() => _mode = v.first),
        ),
        Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Text(_mode == 'full' ? '前景指令和 MCP 可直接操作電腦、刪除或傳送資料。背景指令、網址擷取、移動檔案、分享檔案、角色檔案更新與取消排程仍會逐次詢問。' : '執行指令、改檔案和操作電腦前，會先在手機上請你允許。',
              style: TextStyle(fontSize: 12, color: scheme.outline)),
        ),
        section('主動找你'),
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('每日簡報'), subtitle: Text(_briefingTime), value: _briefing,
            onChanged: (v) => setState(() => _briefing = v), secondary: IconButton(icon: const Icon(Icons.schedule_rounded), onPressed: () => _pickClock(_briefingTime, (v) => _briefingTime = v))),
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('例行關心'), subtitle: Text('每 ${_every.round()} 小時看看有沒有事要提醒（沒事就不打擾）'), value: _checkins, onChanged: (v) => setState(() => _checkins = v)),
        if (_checkins) Slider(min: 1, max: 12, divisions: 11, value: _every.clamp(1, 12), label: '${_every.round()} 小時', onChanged: (v) => setState(() => _every = v)),
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('勿擾時段'), subtitle: Text('$_quietFrom – $_quietTo（你要求的提醒照樣會響）'), value: _quiet, onChanged: (v) => setState(() => _quiet = v)),
        if (_quiet)
          Row(children: [
            TextButton(onPressed: () => _pickClock(_quietFrom, (v) => _quietFrom = v), child: Text('從 $_quietFrom')),
            TextButton(onPressed: () => _pickClock(_quietTo, (v) => _quietTo = v), child: Text('到 $_quietTo')),
          ]),
        section('工具（MCP）'),
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('使用 Claude Code 的 MCP 伺服器'), subtitle: const Text('載入個人與專案設定。連線可能直接啟動本機程式。'), value: _importClaude, onChanged: (v) => setState(() => _importClaude = v)),
        for (final s in info?.mcpServers ?? const <({String name, String source})>[])
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(s.name),
            subtitle: Text(s.source == 'claude' ? '來自 Claude Code' : '來自 bridge 設定'),
            value: !_disabled.contains(s.name),
            onChanged: (v) => setState(() => v == true ? _disabled.remove(s.name) : _disabled.add(s.name)),
          ),
        const SizedBox(height: 24),
        FilledButton(onPressed: _saving ? null : _save, child: Text(_saving ? '儲存中…' : '儲存')),
      ],
    );
  }
}
