import 'dart:convert';

import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/file_download_web.dart' if (dart.library.io) '../../data/file_download_io.dart' as platform;
import '../../data/memory_api.dart';
import '../../util/i18n.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/widgets.dart';
import 'memory_item_page.dart';
import 'memory_widgets.dart';

String presetLabel(Object? preset) => switch (preset) {
  'isolated' => tr('各自獨立', 'Isolated'),
  'project' => tr('同專案共享', 'Same project'),
  'agents' => tr('指定的 Agent', 'Selected agents'),
  'trusted' => tr('信任的電腦', 'Trusted computers'),
  'full' => tr('全部共享', 'Full sharing'),
  _ => '$preset',
};

String _presetText(String preset) => switch (preset) {
  'isolated' => tr('每個 Agent 只看得到自己的記憶和對話，以及你明確分享的內容。', 'Each agent sees only its own memories and chats, and what you share explicitly.'),
  'project' => tr('在同一個專案工作的 Agent 互相看得到。不同專案、沒有專案的對話不會外流。', 'Agents in the same project see each other’s work. Other projects and chats without one stay apart.'),
  'agents' => tr('你選的 Agent 可以跨專案互相查詢，其他 Agent 維持同專案。', 'The agents you choose can look across projects. Others stay within theirs.'),
  'trusted' => tr('同「同專案共享」，再加上你授權的電腦可以查詢這台。', 'Like Same project, and computers you allow can also ask this one.'),
  'full' => tr('這台電腦上所有 Agent、所有專案都互相看得到。', 'All agents on this computer see everything in all projects.'),
  _ => '',
};

class MemoryManageTab extends StatelessWidget {
  const MemoryManageTab({super.key, required this.api});
  final MemoryApi api;

  @override
  Widget build(BuildContext context) {
    final status = api.status;
    if (status == null) {
      return api.error == null ? const Center(child: CircularProgressIndicator()) : MemoryNote(icon: Icons.cloud_off_rounded, title: tr('無法載入', 'Could not load'), text: memoryError(api.error!), action: tr('重試', 'Try again'), onAction: api.refresh);
    }
    final settings = api.settings, index = (status['index'] as Map).cast<String, dynamic>();
    final recall = (settings['recall'] as Map?)?['mode'];
    final found = api.sources.where((s) => s['installed'] == true).length;
    final shared = api.bridges.where((b) => b['grant'] != null).length;
    Widget row(String section, IconData icon, String title, String subtitle, {Widget? trailing}) => ListTile(
      leading: Icon(icon),
      title: Text(title),
      subtitle: Text(subtitle),
      trailing: trailing ?? const Icon(Icons.chevron_right_rounded),
      onTap: () => context.push('/memory/manage?section=$section'),
    );
    return ContentScrollFrame(
      padding: const EdgeInsets.only(top: 8, bottom: 32),
      builder: (context, padding) => ListView(padding: padding, children: [
        SwitchListTile(
          secondary: const Icon(Icons.lightbulb_outline_rounded),
          title: Text(tr('讓 Agent 使用記憶', 'Let agents use memory')),
          subtitle: Text(tr('關閉後不建立索引、不自動提供，Agent 也不能搜尋。已存的記憶會保留。', 'Off: no indexing, nothing is offered and agents cannot search. Saved memories stay.')),
          value: api.enabled,
          onChanged: api.canManage ? (v) => memoryGuard(context, () => api.saveSettings({'enabled': v})) : null,
        ),
        if (!api.canManage) ListTile(leading: const Icon(Icons.lock_outline_rounded), title: Text(tr('只能檢視設定', 'Settings are view-only')), subtitle: Text(tr('要修改請用直接和這台電腦配對的裝置。', 'Use a device paired directly with this computer to change them.'))),
        const Divider(),
        row('sharing', Icons.groups_outlined, tr('分享範圍與權限', 'Sharing and permissions'), presetLabel(api.policy['preset'])),
        row('recall', Icons.auto_awesome_outlined, tr('自動回憶與學習', 'Recall and learning'), switch (recall) { 'off' => tr('不自動提供', 'Nothing is offered automatically'), 'start' => tr('只在新對話開始時提供', 'Offered when a chat starts'), 'always' => tr('每則訊息都查詢', 'Looked up for every message'), _ => tr('需要時自動提供', 'Offered when it helps') }),
        row('sources', Icons.menu_book_outlined, tr('記憶來源', 'Sources'), tr('找到 $found 個 Agent', '$found agents found')),
        row('bridges', Icons.computer_rounded, tr('其他電腦', 'Other computers'), api.bridges.isEmpty ? tr('尚未連結', 'None linked') : tr('連結 ${api.bridges.length} 台，授權 $shared 台', '${api.bridges.length} linked, $shared allowed')),
        row('index', Icons.manage_search_rounded, tr('搜尋索引', 'Search index'), index['phase'] == 'indexing' ? tr('更新中，還有 ${index['pending']} 個對話', 'Updating, ${index['pending']} chats left') : '${tr('${api.counts['conversations']} 個對話、${api.counts['messages']} 則訊息', '${api.counts['conversations']} chats, ${api.counts['messages']} messages')} · ${formatBytes(index['bytes'] as num? ?? 0)}'),
        row('backup', Icons.settings_backup_restore_rounded, tr('備份、匯出與匯入', 'Backup, export and import'), (status['backups'] as List? ?? const []).isEmpty ? tr('尚無備份', 'No backups yet') : tr('每天自動備份，保留 7 份', 'Daily, last 7 kept')),
        row('access', Icons.history_rounded, tr('存取紀錄', 'Access log'), tr('哪個 Agent 在什麼時候讀了什麼', 'Which agent read what, and when')),
      ]),
    );
  }
}

class MemoryManagePage extends StatelessWidget {
  const MemoryManagePage({super.key, required this.section});
  final String section;

  @override
  Widget build(BuildContext context) {
    final api = AppScope.of(context).memory;
    if (api == null) return const SizedBox.shrink();
    return ListenableBuilder(
      listenable: Listenable.merge([api, api.client]),
      builder: (context, _) {
        final (title, body) = switch (section) {
          'recall' => (tr('自動回憶與學習', 'Recall and learning'), () => _Recall(api)),
          'sources' => (tr('記憶來源', 'Sources'), () => _Sources(api)),
          'bridges' => (tr('其他電腦', 'Other computers'), () => _Bridges(api)),
          'index' => (tr('搜尋索引', 'Search index'), () => _Index(api)),
          'backup' => (tr('備份、匯出與匯入', 'Backup, export and import'), () => _Backup(api)),
          'access' => (tr('存取紀錄', 'Access log'), () => _AccessLog(api)),
          _ => (tr('分享範圍與權限', 'Sharing and permissions'), () => _Sharing(api)),
        };
        if (api.status == null && api.error == null && api.client.isOnline) WidgetsBinding.instance.addPostFrameCallback((_) => api.refresh());
        return Scaffold(
          appBar: AppBar(title: Text(title)),
          body: Column(children: [
            const ConnectionBanner(),
            Expanded(child: api.status == null ? (api.error == null ? const Center(child: CircularProgressIndicator()) : MemoryNote(icon: Icons.cloud_off_rounded, title: tr('無法載入', 'Could not load'), text: memoryError(api.error!), action: tr('重試', 'Try again'), onAction: api.refresh)) : body()),
          ]),
        );
      },
    );
  }
}

class _Section extends StatelessWidget {
  const _Section(this.title, {this.text});
  final String title;
  final String? text;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 22, 16, 4),
    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(title, style: Theme.of(context).textTheme.titleSmall?.copyWith(color: Theme.of(context).colorScheme.primary)),
      if (text != null) Padding(padding: const EdgeInsets.only(top: 3), child: Text(text!, style: TextStyle(fontSize: 13, height: 1.45, color: Theme.of(context).colorScheme.onSurfaceVariant))),
    ]),
  );
}

ListView _page(EdgeInsets padding, List<Widget> children) => ListView(padding: padding, children: children);

class _Choice extends StatelessWidget {
  const _Choice({required this.title, required this.value, required this.options, required this.onChanged, this.subtitle, this.icon});
  final String title;
  final String? subtitle;
  final String value;
  final Map<String, String> options;
  final ValueChanged<String>? onChanged;
  final IconData? icon;

  @override
  Widget build(BuildContext context) => ListTile(
    leading: icon == null ? null : Icon(icon),
    title: Text(title),
    subtitle: subtitle == null ? null : Text(subtitle!),
    trailing: DropdownButton<String>(
      value: options.containsKey(value) ? value : options.keys.first,
      underline: const SizedBox.shrink(),
      items: [for (final e in options.entries) DropdownMenuItem(value: e.key, child: Text(e.value))],
      onChanged: onChanged == null ? null : (v) { if (v != null && v != value) onChanged!(v); },
    ),
  );
}

// ───────────────────────────── sharing ─────────────────────────────

class _Sharing extends StatelessWidget {
  const _Sharing(this.api);
  final MemoryApi api;

  @override
  Widget build(BuildContext context) {
    final p = api.policy, can = api.canManage;
    final preset = '${p['preset']}';
    final chosen = [...(p['agents'] as List? ?? const []).cast<String>()];
    final private = [...(p['privateProjects'] as List? ?? const []).cast<String>()];
    final rules = jsonList(p['rules']);
    Future<void> save(Json change) async => memoryGuard(context, () => api.savePolicy(change));
    Future<void> choose(String? v) async {
      if (v == null || v == preset) return;
      if (v == 'full' && !await memoryConfirm(context, title: tr('開放全部共享？', 'Share everything?'), text: tr('這台電腦上每個 Agent 都能讀到所有專案的記憶和對話內容，包含沒有專案的對話。Agent 會把讀到的內容送到各自的模型服務。', 'Every agent on this computer can read memories and chats of all projects, including chats without one. What an agent reads is sent to its model provider.'), action: tr('全部共享', 'Share everything'))) return;
      if (context.mounted) await save({'preset': v});
    }
    return ContentScrollFrame(
      padding: const EdgeInsets.only(bottom: 40),
      builder: (context, padding) => _page(padding, [
        _Section(tr('誰可以看到誰的記憶', 'Who sees whose memories'), text: tr('由這台電腦的 Codeaw 判斷，不會每次詢問，也不採信 Agent 自己的說法。', 'Decided by Codeaw on this computer. It does not ask each time and never relies on what an agent claims.')),
        RadioGroup<String>(
          groupValue: preset,
          onChanged: can ? choose : (_) {},
          child: Column(children: [
            for (final v in ['isolated', 'project', 'agents', 'trusted', 'full']) RadioListTile<String>(value: v, enabled: can, title: Text(presetLabel(v)), subtitle: Text(_presetText(v))),
          ]),
        ),
        if (preset == 'agents')
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
            child: Wrap(spacing: 8, runSpacing: 4, children: [
              for (final a in api.agents) FilterChip(label: Text('${a['name']}'), selected: chosen.contains(a['id']), onSelected: can ? (on) => save({'agents': on ? [...chosen, '${a['id']}'] : ([...chosen]..remove(a['id']))}) : null),
            ]),
          ),
        const Divider(),
        _Choice(icon: Icons.forum_outlined, title: tr('過去的對話', 'Past chats'), subtitle: tr('其他 Agent 能讀到多少', 'How much other agents can read'), value: '${p['conversations']}',
          options: {'full': tr('完整內容', 'Full text'), 'summary': tr('只有摘要', 'Summary only'), 'off': tr('不分享', 'Nothing')}, onChanged: can ? (v) => save({'conversations': v}) : null),
        _Choice(icon: Icons.edit_note_rounded, title: tr('Agent 寫入記憶', 'Agents saving memories'), subtitle: tr('刪除一律要你同意', 'Deleting always needs your approval'), value: '${p['write']}',
          options: {'balanced': tr('一般直接存', 'Mostly direct'), 'review': tr('全部先審核', 'Review all'), 'allow': tr('全部直接存', 'All direct'), 'off': tr('不允許', 'Not allowed')}, onChanged: can ? (v) => save({'write': v}) : null),
        if (p['write'] == 'balanced') Padding(padding: const EdgeInsets.fromLTRB(56, 0, 16, 8), child: Text(tr('專案內的記憶直接存；關於你的偏好和給所有專案的內容先審核。', 'Project memories are saved directly. Facts about you and memories for all projects are reviewed first.'), style: TextStyle(fontSize: 13, color: Theme.of(context).colorScheme.onSurfaceVariant))),
        SwitchListTile(secondary: const Icon(Icons.lan_outlined), title: Text(tr('可以查詢其他電腦', 'May ask other computers')), subtitle: Text(tr('對方那台電腦仍會決定要不要回答', 'The other computer still decides what it answers')), value: p['remote'] == true, onChanged: can ? (v) => save({'remote': v}) : null),
        _Section(tr('私人專案', 'Private projects'), text: tr('不論上面怎麼設定，這些專案都不讓其他 Agent 和其他電腦看到。', 'Never shown to other agents or computers, whatever is chosen above.')),
        for (final key in private)
          ListTile(leading: const Icon(Icons.visibility_off_outlined), title: Text('${api.projects.where((x) => x['key'] == key).firstOrNull?['name'] ?? key}'), trailing: IconButton(tooltip: tr('移除', 'Remove'), icon: const Icon(Icons.close_rounded), onPressed: can ? () => save({'privateProjects': [...private]..remove(key)}) : null)),
        ListTile(leading: const Icon(Icons.add_rounded), title: Text(tr('加入私人專案', 'Add a private project')), enabled: can && api.projects.any((x) => !private.contains(x['key'])), onTap: () async {
          final key = await _pickProject(context, api, except: private);
          if (key != null && context.mounted) await save({'privateProjects': [...private, key]});
        }),
        _Section(tr('例外規則', 'Exceptions'), text: tr('給特定 Agent 一次性、限時或永久的權限，或明確禁止。', 'Give one agent access once, for a while or for good, or refuse it.')),
        for (final r in rules)
          ListTile(
            leading: Icon(r['effect'] == 'deny' ? Icons.block_rounded : Icons.check_circle_outline_rounded),
            title: Text(_ruleTitle(api, r)),
            subtitle: Text(_ruleLimits(api, r)),
            trailing: IconButton(tooltip: tr('撤銷', 'Revoke'), icon: const Icon(Icons.close_rounded), onPressed: can ? () => save({'rules': [for (final x in rules) if (x['id'] != r['id']) x]}) : null),
          ),
        ListTile(leading: const Icon(Icons.add_rounded), title: Text(tr('新增例外', 'Add an exception')), enabled: can, onTap: () async {
          final rule = await showAdaptiveSheet<Json>(context: context, builder: (_) => _RuleSheet(api));
          if (rule != null && context.mounted) await save({'rules': [...rules, rule]});
        }),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 24, 16, 0),
          child: Text(
            tr('這些設定只管透過 Codeaw 的查詢。如果 Agent 本身能讀取整台電腦的檔案，它仍可能直接打開其他 Agent 的檔案。要完全隔離，請使用該 Agent 的 sandbox 或不同的系統帳號。',
                'These settings cover what goes through Codeaw. An agent that may read any file on the computer can still open another agent’s files directly. For full isolation use that agent’s sandbox or a separate system account.'),
            style: TextStyle(fontSize: 13, height: 1.5, color: Theme.of(context).colorScheme.onSurfaceVariant),
          ),
        ),
      ]),
    );
  }
}

Future<String?> _pickProject(BuildContext context, MemoryApi api, {List<String> except = const []}) => showAdaptiveSheet<String>(
  context: context,
  builder: (ctx) => SafeArea(
    child: ListView(shrinkWrap: true, children: [
      for (final p in api.projects)
        if (!except.contains(p['key'])) ListTile(leading: const Icon(Icons.folder_outlined), title: Text('${p['name']}'), subtitle: Text('${p['key']}'.replaceFirst(RegExp('^(git|path):'), ''), maxLines: 1, overflow: TextOverflow.ellipsis), onTap: () => Navigator.pop(ctx, '${p['key']}')),
    ]),
  ),
);

String _ruleTitle(MemoryApi api, Json r) {
  final reader = '${r['reader']}', source = '${r['source']}';
  final who = reader == '*' ? tr('所有 Agent', 'All agents') : reader.startsWith('bridge:') ? '${api.bridges.where((b) => 'bridge:${b['bridgeId']}' == reader).firstOrNull?['name'] ?? tr('其他電腦', 'another computer')}' : api.agentName(reader);
  final whose = source == '*' ? tr('所有 Agent', 'all agents') : api.agentName(source);
  return r['effect'] == 'deny' ? tr('$who 不能看 $whose 的內容', '$who may not see $whose') : tr('$who 可以看 $whose 的內容', '$who may see $whose');
}

String _ruleLimits(MemoryApi api, Json r) => [
  r['session'] != null ? tr('單一對話', 'One chat') : r['project'] == '*' ? tr('所有專案', 'All projects') : '${api.projects.where((p) => p['key'] == r['project']).firstOrNull?['name'] ?? r['project']}',
  switch (r['access']) { 'memory' => tr('只限記憶', 'Memories only'), 'conversation' => tr('只限對話', 'Chats only'), _ => tr('記憶和對話', 'Memories and chats') },
  if (r['uses'] != null) tr('剩 ${r['uses']} 次查詢', '${r['uses']} queries left') else if (r['expires'] != null) (memoryTime(r['expires'])!.isBefore(DateTime.now()) ? tr('已過期', 'Expired') : tr('到 ${memoryTime(r['expires']).toString().substring(0, 16)}', 'Until ${memoryTime(r['expires']).toString().substring(0, 16)}')) else tr('直到撤銷', 'Until revoked'),
].join(' · ');

class _RuleSheet extends StatefulWidget {
  const _RuleSheet(this.api);
  final MemoryApi api;

  @override
  State<_RuleSheet> createState() => _RuleSheetState();
}

class _RuleSheetState extends State<_RuleSheet> {
  String _effect = 'allow', _reader = '*', _source = '*', _project = '*', _access = 'all', _length = 'day';

  @override
  Widget build(BuildContext context) {
    final api = widget.api;
    final agents = {'*': tr('所有 Agent', 'All agents'), for (final a in api.agents) '${a['id']}': '${a['name']}'};
    Widget pick(String label, String value, Map<String, String> options, ValueChanged<String> set) => Padding(
      padding: const EdgeInsets.only(top: 12),
      child: DropdownButtonFormField<String>(initialValue: value, isExpanded: true, decoration: InputDecoration(labelText: label), items: [for (final e in options.entries) DropdownMenuItem(value: e.key, child: Text(e.value, overflow: TextOverflow.ellipsis))], onChanged: (v) => setState(() => set(v!))),
    );
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(tr('新增例外', 'Add an exception'), style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 12),
          SegmentedButton<String>(segments: [ButtonSegment(value: 'allow', label: Text(tr('允許', 'Allow'))), ButtonSegment(value: 'deny', label: Text(tr('禁止', 'Refuse')))], selected: {_effect}, onSelectionChanged: (v) => setState(() => _effect = v.first)),
          pick(tr('誰要查詢', 'Who asks'), _reader, {...agents, for (final b in api.bridges) 'bridge:${b['bridgeId']}': tr('電腦：${b['name']}', 'Computer: ${b['name']}')}, (v) => _reader = v),
          pick(tr('查詢誰的內容', 'Whose content'), _source, agents, (v) => _source = v),
          pick(tr('專案', 'Project'), _project, {'*': tr('所有專案', 'All projects'), for (final p in api.projects.take(80)) '${p['key']}': '${p['name']}'}, (v) => _project = v),
          pick(tr('內容', 'Content'), _access, {'all': tr('記憶和對話', 'Memories and chats'), 'memory': tr('只限記憶', 'Memories only'), 'conversation': tr('只限對話', 'Chats only')}, (v) => _access = v),
          if (_effect == 'allow') pick(tr('期限', 'How long'), _length, {'once': tr('只限一次查詢', 'One query'), 'hour': tr('一小時', 'One hour'), 'day': tr('一天', 'One day'), 'week': tr('一週', 'One week'), 'always': tr('直到我撤銷', 'Until I revoke it')}, (v) => _length = v),
          const SizedBox(height: 20),
          FilledButton(
            onPressed: () {
              final now = DateTime.now();
              final hours = {'hour': 1, 'day': 24, 'week': 168}[_length];
              Navigator.pop(context, <String, dynamic>{
                'id': 'r${now.microsecondsSinceEpoch}', 'effect': _effect, 'reader': _reader, 'source': _source, 'project': _project, 'access': _access,
                if (_effect == 'allow' && _length == 'once') 'uses': 1,
                if (_effect == 'allow' && hours != null) 'expires': now.add(Duration(hours: hours)).millisecondsSinceEpoch,
              });
            },
            child: Text(tr('加入', 'Add')),
          ),
        ]),
      ),
    );
  }
}

// ───────────────────────────── recall ─────────────────────────────

class _Recall extends StatelessWidget {
  const _Recall(this.api);
  final MemoryApi api;

  @override
  Widget build(BuildContext context) {
    final s = api.settings, r = (s['recall'] as Map).cast<String, dynamic>(), can = api.canManage;
    final skip = [...(r['skipAgents'] as List? ?? const []).cast<String>()];
    Future<void> recall(Json change) async => memoryGuard(context, () => api.saveSettings({'recall': {...r, ...change}}));
    Future<void> save(Json change) async => memoryGuard(context, () => api.saveSettings(change));
    Widget tokens(String title, String subtitle, num value, List<int> steps, Future<void> Function(int) set) =>
        _Choice(title: title, subtitle: subtitle, value: '$value', options: {for (final n in {...steps, value.toInt()}.toList()..sort()) '$n': '$n tokens'}, onChanged: can ? (v) => set(int.parse(v)) : null);
    return ContentScrollFrame(
      padding: const EdgeInsets.only(bottom: 40),
      builder: (context, padding) => _page(padding, [
        _Section(tr('自動提供記憶', 'Offering memories automatically'), text: tr('和你的訊息分開附上，聊天裡會標示這次用了哪些。Agent 隨時都能自己搜尋。', 'Attached separately from your message; the chat shows what was used. Agents can always search on their own.')),
        RadioGroup<String>(
          groupValue: '${r['mode']}',
          onChanged: can ? (v) => recall({'mode': v}) : (_) {},
          child: Column(children: [
            for (final (v, title, text) in [
              ('smart', tr('需要時', 'When it helps'), tr('新對話開始時，以及你提到之前的工作或其他 Agent 時', 'When a chat starts and when you mention earlier work or another agent')),
              ('start', tr('只在新對話開始時', 'Only when a chat starts'), tr('使用最少的 token', 'Uses the fewest tokens')),
              ('always', tr('每則訊息', 'Every message'), tr('最不會漏，但會多用 token', 'Misses the least, uses more tokens')),
              ('off', tr('不自動提供', 'Never'), tr('Agent 需要時自己搜尋', 'Agents search when they need to')),
            ]) RadioListTile<String>(value: v, enabled: can, title: Text(title), subtitle: Text(text)),
          ]),
        ),
        SwitchListTile(title: Text(tr('壓縮 context 後重新提供', 'Again after the context was compacted')), subtitle: Text(tr('把這個對話的目標和進度交還給 Agent', 'Gives the agent back this chat’s goal and status')), value: r['afterCompaction'] == true, onChanged: can && r['mode'] != 'off' ? (v) => recall({'afterCompaction': v}) : null),
        const Divider(),
        tokens(tr('新對話開始', 'Start of a chat'), tr('最多附上多少', 'Upper limit'), r['startTokens'] as num, [300, 600, 900, 1500, 3000], (n) => recall({'startTokens': n})),
        tokens(tr('之後每則訊息', 'Each later message'), tr('最多附上多少', 'Upper limit'), r['turnTokens'] as num, [200, 500, 1000, 2000], (n) => recall({'turnTokens': n})),
        tokens(tr('Agent 自己查詢', 'An agent’s own query'), tr('每次結果的預設長度', 'Default size of one result'), s['queryTokens'] as num, [1000, 2500, 5000, 10000], (n) => save({'queryTokens': n})),
        _Section(tr('不自動提供給', 'Never offer to')),
        Padding(padding: const EdgeInsets.fromLTRB(16, 6, 16, 8), child: Wrap(spacing: 8, runSpacing: 4, children: [
          for (final a in api.client.agents) FilterChip(label: Text(a.name), selected: skip.contains(a.id), onSelected: can ? (on) => recall({'skipAgents': on ? [...skip, a.id] : ([...skip]..remove(a.id))}) : null),
        ])),
        _Section(tr('工作結束後', 'After work is done')),
        SwitchListTile(title: Text(tr('保留交接資料', 'Keep handoff notes')), subtitle: Text(tr('每回合記下目標、進度、檔案和分支，不使用模型', 'Goal, status, files and branch after each turn; no model involved')), value: s['checkpoints'] == true, onChanged: can ? (v) => save({'checkpoints': v}) : null),
        _Choice(title: tr('整理可重用的經驗', 'Notice reusable lessons'), subtitle: api.status?['distill'] == true ? tr('用夥伴的輔助模型，計入每日額度', 'Uses the Companion’s utility model and daily limit') : tr('需要先設定夥伴和輔助模型', 'Needs the Companion with a utility model'), value: '${s['learn']}',
          options: {'off': tr('關閉', 'Off'), 'review': tr('先給我審核', 'Review first'), 'auto': tr('自動儲存', 'Save directly')}, onChanged: can ? (v) => save({'learn': v}) : null),
      ]),
    );
  }
}

// ───────────────────────────── sources ─────────────────────────────

class _Sources extends StatelessWidget {
  const _Sources(this.api);
  final MemoryApi api;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme, can = api.canManage;
    final index = (api.settings['index'] as Map).cast<String, dynamic>();
    final disabled = [...(index['disabled'] as List? ?? const []).cast<String>()], hidden = [...(api.policy['hiddenSources'] as List? ?? const []).cast<String>()];
    final custom = jsonList(api.settings['sources']);
    final installed = [for (final s in api.sources) if (s['installed'] == true || s['custom'] == true) s], absent = [for (final s in api.sources) if (s['installed'] != true && s['custom'] != true) s];
    Widget card(Json s) {
      final id = '${s['id']}', on = s['enabled'] == true;
      final caps = (s['capabilities'] as Map?) ?? const {};
      return Card(
        margin: const EdgeInsets.fromLTRB(12, 6, 12, 6),
        child: ExpansionTile(
          shape: const Border(),
          leading: s['custom'] == true ? const Icon(Icons.folder_outlined) : AgentAvatar(agentId: (s['agents'] as List? ?? const []).cast<String?>().firstOrNull ?? id, label: '${s['name']}'),
          title: Text('${s['name']}'),
          subtitle: Text(
            s['error'] != null ? tr('讀取失敗', 'Could not be read') : !on ? tr('已停用', 'Turned off') : [if (caps['memory'] == true) tr('${s['entries'] ?? 0} 則記憶', '${s['entries'] ?? 0} memories'), if (caps['conversations'] == true) tr('${s['conversations'] ?? 0} 個對話', '${s['conversations'] ?? 0} chats')].join(' · '),
            style: s['error'] != null ? TextStyle(color: scheme.error) : null,
          ),
          childrenPadding: const EdgeInsets.fromLTRB(16, 0, 8, 12),
          expandedCrossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (s['error'] != null) Text('${s['error']}', style: TextStyle(color: scheme.error)),
            if (s['root'] != null) SelectableText('${s['root']}', style: TextStyle(fontSize: 13, color: scheme.onSurfaceVariant)),
            if (s['notes'] != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text('${s['notes']}', style: TextStyle(fontSize: 13, height: 1.45, color: scheme.onSurfaceVariant))),
            if (caps['memory'] != true) Padding(padding: const EdgeInsets.only(top: 6), child: Text(tr('這個 Agent 沒有自己的記憶功能，只能搜尋對話。', 'This agent has no memory of its own; only its chats are searchable.'), style: const TextStyle(fontSize: 13))),
            if (id != 'companion') SwitchListTile(contentPadding: EdgeInsets.zero, title: Text(tr('讀取這個來源', 'Read this source')), value: !disabled.contains(id), onChanged: can ? (v) => memoryGuard(context, () => api.saveSettings({'index': {...index, 'disabled': v ? ([...disabled]..remove(id)) : [...disabled, id]}})) : null),
            SwitchListTile(contentPadding: EdgeInsets.zero, title: Text(tr('可分享給其他 Agent', 'May be shared with other agents')), subtitle: Text(tr('關閉後只有它自己和你看得到', 'Off: only the agent itself and you see it')), value: !hidden.contains(id), onChanged: can ? (v) => memoryGuard(context, () => api.savePolicy({'hiddenSources': v ? ([...hidden]..remove(id)) : [...hidden, id]})) : null),
            if (s['custom'] == true) TextButton.icon(onPressed: can ? () => memoryGuard(context, () => api.saveSettings({'sources': [for (final c in custom) if (c['id'] != id) c]})) : null, icon: const Icon(Icons.delete_outline_rounded), label: Text(tr('移除來源', 'Remove source'))),
          ],
        ),
      );
    }
    return ContentScrollFrame(
      padding: const EdgeInsets.only(bottom: 40),
      builder: (context, padding) => _page(padding, [
        SwitchListTile(title: Text(tr('讀取各 Agent 自己的記憶和歷史', 'Read the agents’ own memories and histories')), subtitle: Text(tr('唯讀，Agent 沒在執行也能讀。關閉後只搜尋 Codeaw 裡的對話。', 'Read-only, and works while they are not running. Off: only chats in Codeaw are searched.')), value: index['native'] == true, onChanged: can ? (v) => memoryGuard(context, () => api.saveSettings({'index': {...index, 'native': v}})) : null),
        for (final s in installed) card(s),
        ListTile(leading: const Icon(Icons.create_new_folder_outlined), title: Text(tr('加入資料夾或檔案', 'Add a folder or file')), subtitle: Text(tr('電腦上的 Markdown 筆記', 'Markdown notes on the computer')), enabled: can, onTap: () async {
          final source = await _addSource(context, api);
          if (source != null && context.mounted) await memoryGuard(context, () => api.saveSettings({'sources': [...custom, source]}));
        }),
        if (absent.isNotEmpty) ...[
          _Section(tr('也支援，但這台電腦沒有找到', 'Also supported, not found on this computer')),
          Padding(padding: const EdgeInsets.fromLTRB(16, 6, 16, 0), child: Text(absent.map((s) => '${s['name']}').join('、'), style: TextStyle(color: scheme.onSurfaceVariant))),
        ],
      ]),
    );
  }
}

Future<Json?> _addSource(BuildContext context, MemoryApi api) async {
  final name = TextEditingController(), path = TextEditingController(), cwd = TextEditingController();
  final result = await showDialog<Json>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(tr('加入記憶來源', 'Add a source')),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          TextField(controller: name, autofocus: true, decoration: InputDecoration(labelText: tr('名稱', 'Name'))),
          TextField(controller: path, decoration: InputDecoration(labelText: tr('電腦上的路徑', 'Path on the computer'), hintText: '~/notes')),
          TextField(controller: cwd, decoration: InputDecoration(labelText: tr('只屬於這個專案資料夾（可留空）', 'Only for this project folder (optional)'))),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('取消', 'Cancel'))),
        FilledButton(onPressed: () {
          if (name.text.trim().isEmpty || path.text.trim().isEmpty) return;
          Navigator.pop(ctx, <String, dynamic>{'id': 'custom-${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}', 'name': name.text.trim(), 'path': path.text.trim(), if (cwd.text.trim().isNotEmpty) 'cwd': cwd.text.trim()});
        }, child: Text(tr('加入', 'Add'))),
      ],
    ),
  );
  WidgetsBinding.instance.addPostFrameCallback((_) { name.dispose(); path.dispose(); cwd.dispose(); });
  return result;
}

// ───────────────────────────── other computers ─────────────────────────────

class _Bridges extends StatelessWidget {
  const _Bridges(this.api);
  final MemoryApi api;

  @override
  Widget build(BuildContext context) {
    final can = api.canManage, scheme = Theme.of(context).colorScheme;
    final sync = (api.settings['sync'] as Map).cast<String, dynamic>();
    final from = [...(sync['from'] as List? ?? const []).cast<String>()];
    final grants = (api.policy['bridges'] as Map? ?? const {}).cast<String, dynamic>();
    final preset = api.policy['preset'], open = preset == 'trusted' || preset == 'full';
    if (api.bridges.isEmpty) {
      return MemoryNote(icon: Icons.computer_rounded, title: tr('還沒有連結其他電腦', 'No other computers linked'), text: tr('連結後，可以讓兩台電腦上的 Agent 互相查詢記憶。資料留在各自的電腦，不經過雲端。', 'Once linked, agents on both can look up each other’s memories. Data stays on each computer and never goes through a cloud.'), action: tr('管理連結', 'Manage links'), onAction: () => context.push('/subbridges'));
    }
    return ContentScrollFrame(
      padding: const EdgeInsets.only(bottom: 40),
      builder: (context, padding) => _page(padding, [
        if (!open && (grants.isNotEmpty || preset != 'project')) ListTile(leading: const Icon(Icons.info_outline_rounded),
          title: Text(tr('分享範圍是「${presetLabel(preset)}」，下面的授權不會生效。', 'Sharing is set to ${presetLabel(preset)}, so nothing below takes effect.')),
          trailing: TextButton(onPressed: can ? () => memoryGuard(context, () => api.savePolicy({'preset': 'trusted'})) : null, child: Text(tr('改成「信任的電腦」', 'Use Trusted computers')))),
        for (final b in api.bridges) Builder(builder: (context) {
          final id = '${b['bridgeId']}', name = '${b['name']}';
          final grant = (grants[id] as Map?)?.cast<String, dynamic>();
          final copies = (b['copies'] as Map?)?['count'];
          Future<void> save(Json? next) async => memoryGuard(context, () => api.savePolicy({if (next != null && preset == 'project') 'preset': 'trusted', 'bridges': {for (final e in grants.entries) if (e.key != id) e.key: e.value, id: ?next}}));
          void set(Json change) => save({...grant!, ...change});
          return Card(
            margin: const EdgeInsets.fromLTRB(12, 10, 12, 4),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              ListTile(leading: Icon(Icons.computer_rounded, color: b['online'] == true ? scheme.success : scheme.outline), title: Text(name), subtitle: Text([b['online'] == true ? tr('已連線', 'Online') : tr('離線', 'Offline'), if (b['lastError'] != null) '${b['lastError']}'].join(' · '))),
              const Divider(height: 1),
              SwitchListTile(title: Text(tr('允許 $name 查詢這台電腦', 'Let $name ask this computer')), subtitle: Text(grant == null ? tr('目前不能', 'Not allowed') : !open ? tr('目前沒有生效', 'Not in effect') : tr('隨時可以撤銷，立即生效', 'Can be revoked at any time, effective at once')), value: grant != null,
                onChanged: can ? (v) => save(v ? {'generation': '-', 'memory': true, 'conversations': 'off', 'projects': 'same', 'incoming': 'review', 'sync': false} : null) : null),
              if (grant != null) ...[
                SwitchListTile(title: Text(tr('記憶', 'Memories')), value: grant['memory'] == true, onChanged: can ? (v) => set({'memory': v}) : null),
                _Choice(title: tr('過去的對話', 'Past chats'), value: '${grant['conversations']}', options: {'off': tr('不分享', 'Nothing'), 'summary': tr('只有摘要', 'Summary only'), 'full': tr('完整內容', 'Full text')}, onChanged: can ? (v) => set({'conversations': v}) : null),
                _Choice(title: tr('專案', 'Projects'), value: grant['projects'] is String ? '${grant['projects']}' : 'list', options: {'same': tr('相同的 repo', 'Same repository'), '*': tr('所有專案', 'All projects'), if (grant['projects'] is List) 'list': tr('${(grant['projects'] as List).length} 個指定專案', '${(grant['projects'] as List).length} chosen'), 'pick': tr('指定一個…', 'Choose one…')}, onChanged: can ? (v) async {
                  if (v == 'pick') {
                    final key = await _pickProject(context, api, except: grant['projects'] is List ? (grant['projects'] as List).cast<String>() : const []);
                    if (key != null) set({'projects': [if (grant['projects'] is List) ...grant['projects'] as List, key]});
                  } else if (v != 'list') { set({'projects': v}); }
                } : null),
                _Choice(title: tr('對方傳來的記憶', 'Memories it sends here'), value: '${grant['incoming']}', options: {'review': tr('先審核', 'Review first'), 'allow': tr('直接接受', 'Accept'), 'off': tr('拒收', 'Refuse')}, onChanged: can ? (v) => set({'incoming': v}) : null),
                SwitchListTile(title: Text(tr('允許保存副本', 'May keep copies')), subtitle: Text(tr('對方離線時也能用。撤銷後副本會被刪除。', 'Usable there while offline. Copies are removed once revoked.')), value: grant['sync'] == true, onChanged: can ? (v) => set({'sync': v}) : null),
                _Choice(title: tr('期限', 'Until'), value: grant['expires'] == null ? 'always' : 'set', options: {'always': tr('直到撤銷', 'Revoked'), if (grant['expires'] != null) 'set': memoryTime(grant['expires']).toString().substring(0, 16), '1': tr('一天', 'One day'), '7': tr('一週', 'One week'), '30': tr('30 天', '30 days')}, onChanged: can ? (v) {
                  final days = int.tryParse(v);
                  if (v == 'always') { save({...grant}..remove('expires')); } else if (days != null) { set({'expires': DateTime.now().add(Duration(days: days)).millisecondsSinceEpoch}); }
                } : null),
              ],
              const Divider(height: 1),
              SwitchListTile(title: Text(tr('把 $name 的共享記憶存一份在這裡', 'Keep a copy of $name’s shared memories here')), subtitle: Text(from.contains(id) ? tr('${copies ?? 0} 份副本，每 ${sync['minutes']} 分鐘更新', '${copies ?? 0} copies, updated every ${sync['minutes']} minutes') : b['memory'] == true ? tr('需要對方允許保存副本', 'The other computer must allow copies') : tr('對方沒有開放記憶分享', 'It does not share memories')), value: from.contains(id),
                onChanged: can && (b['memory'] == true || from.contains(id)) ? (v) => memoryGuard(context, () => api.saveSettings({'sync': {...sync, 'from': v ? [...from, id] : ([...from]..remove(id))}})) : null),
            ]),
          );
        }),
        if (from.isNotEmpty) Padding(padding: const EdgeInsets.all(16), child: OutlinedButton.icon(onPressed: can ? () async {
          final r = await memoryGuard(context, () => api.change('sync'));
          if (r != null && context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text((r['bridges'] as Map? ?? const {}).values.join('\n'))));
        } : null, icon: const Icon(Icons.sync_rounded), label: Text(tr('立即更新副本', 'Update copies now')))),
      ]),
    );
  }
}

// ───────────────────────────── index ─────────────────────────────

class _Index extends StatelessWidget {
  const _Index(this.api);
  final MemoryApi api;

  @override
  Widget build(BuildContext context) {
    final can = api.canManage, scheme = Theme.of(context).colorScheme;
    final index = (api.status!['index'] as Map).cast<String, dynamic>(), settings = (api.settings['index'] as Map).cast<String, dynamic>();
    final semantic = (api.settings['semantic'] as Map).cast<String, dynamic>(), state = (api.status!['semantic'] as Map).cast<String, dynamic>();
    final total = (index['total'] as num?) ?? 0, pending = (index['pending'] as num?) ?? 0;
    return ContentScrollFrame(
      padding: const EdgeInsets.only(bottom: 40),
      builder: (context, padding) => _page(padding, [
        ListTile(
          leading: const Icon(Icons.manage_search_rounded),
          title: Text(index['phase'] == 'indexing' ? tr('正在更新', 'Updating') : index['phase'] == 'scanning' ? tr('正在檢查變更', 'Checking for changes') : tr('已是最新', 'Up to date')),
          subtitle: Text([tr('${api.counts['conversations']} 個對話、${api.counts['messages']} 則訊息、${api.counts['memories']} 則記憶', '${api.counts['conversations']} chats, ${api.counts['messages']} messages, ${api.counts['memories']} memories'), if (index['lastPass'] != null) tr('更新於 ${memoryAgo(memoryTime(index['lastPass']))}', 'updated ${memoryAgo(memoryTime(index['lastPass']))}')].join('\n')),
        ),
        if (index['phase'] == 'indexing' && total > 0) Padding(padding: const EdgeInsets.symmetric(horizontal: 16), child: LinearProgressIndicator(value: 1 - pending / total)),
        ListTile(title: Text(tr('佔用空間', 'Size')), trailing: Text('${formatBytes(index['bytes'] as num? ?? 0)} / ${settings['maxMb']} MB')),
        if (index['full'] == true) ListTile(leading: Icon(Icons.warning_amber_rounded, color: scheme.warning), title: Text(tr('已達上限，最舊的對話沒有收錄', 'The limit is reached; the oldest chats are left out'))),
        if ((index['errors'] as num? ?? 0) > 0) ListTile(leading: Icon(Icons.warning_amber_rounded, color: scheme.warning), title: Text(tr('${index['errors']} 個檔案讀取失敗，下次會再試', '${index['errors']} files could not be read and will be tried again'))),
        _Choice(title: tr('大小上限', 'Limit'), value: '${settings['maxMb']}', options: {for (final n in {256, 512, 1024, 2048, 4096, (settings['maxMb'] as num).toInt()}.toList()..sort()) '$n': n < 1024 ? '$n MB' : '${(n / 1024).toStringAsFixed(n % 1024 == 0 ? 0 : 1)} GB'}, onChanged: can ? (v) => memoryGuard(context, () => api.saveSettings({'index': {...settings, 'maxMb': int.parse(v)}})) : null),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
          child: Wrap(spacing: 8, children: [
            OutlinedButton.icon(onPressed: () => memoryGuard(context, () => api.change('refresh')), icon: const Icon(Icons.refresh_rounded), label: Text(tr('檢查變更', 'Check now'))),
            OutlinedButton.icon(onPressed: can ? () async {
              if (await memoryConfirm(context, title: tr('重建索引？', 'Rebuild the index?'), text: tr('會重新讀取所有歷史，期間搜尋結果不完整。記憶本身不受影響。', 'All histories are read again and results are incomplete meanwhile. Memories themselves are not affected.'), action: tr('重建', 'Rebuild')) && context.mounted) await memoryGuard(context, () => api.change('rebuild'));
            } : null, icon: const Icon(Icons.restart_alt_rounded), label: Text(tr('重建索引', 'Rebuild'))),
          ]),
        ),
        _Section(tr('語意搜尋（選用）', 'Semantic search (optional)'), text: tr('用本機的 embedding 模型找出用詞不同但意思相近的內容。不開啟也能正常搜尋。', 'Uses an embedding model on the computer to find things said in other words. Search works without it.')),
        SwitchListTile(title: Text(tr('使用語意搜尋', 'Use semantic search')), subtitle: Text(state['error'] != null ? '${state['error']}' : semantic['enabled'] == true ? tr('已處理 ${state['vectors']} 項', '${state['vectors']} entries prepared') : tr('需要 Ollama 或相容的服務', 'Needs Ollama or a compatible service')), value: semantic['enabled'] == true, onChanged: can ? (v) => memoryGuard(context, () => api.saveSettings({'semantic': {...semantic, 'enabled': v}})) : null),
        ListTile(title: Text(tr('服務網址與模型', 'Endpoint and model')), subtitle: Text('${semantic['baseUrl']}\n${semantic['model']}'), enabled: can, trailing: const Icon(Icons.edit_outlined), onTap: () => _editSemantic(context, api, semantic)),
      ]),
    );
  }
}

Future<void> _editSemantic(BuildContext context, MemoryApi api, Json semantic) async {
  final url = TextEditingController(text: '${semantic['baseUrl']}'), model = TextEditingController(text: '${semantic['model']}'), key = TextEditingController();
  var remote = semantic['allowRemote'] == true;
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => StatefulBuilder(
      builder: (ctx, set) => AlertDialog(
        title: Text(tr('Embedding 服務', 'Embedding service')),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            TextField(controller: url, decoration: InputDecoration(labelText: tr('網址（OpenAI 相容）', 'URL (OpenAI-compatible)'))),
            TextField(controller: model, decoration: InputDecoration(labelText: tr('模型', 'Model'))),
            TextField(controller: key, obscureText: true, decoration: InputDecoration(labelText: tr('API key（可留空）', 'API key (optional)'), hintText: api.status?['hasSemanticKey'] == true ? tr('已設定', 'Set') : null)),
            CheckboxListTile(contentPadding: EdgeInsets.zero, value: remote, onChanged: (v) => set(() => remote = v!), title: Text(tr('允許送到這台電腦以外的服務', 'Allow a service outside this computer')), subtitle: Text(tr('記憶和對話標題、開頭會傳過去，可能計費', 'Memories and the titles and openings of chats are sent there, possibly at a cost'))),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('取消', 'Cancel'))), FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(tr('儲存', 'Save')))],
      ),
    ),
  );
  if (ok == true && context.mounted) {
    await memoryGuard(context, () => api.saveSettings({'semantic': {...semantic, 'baseUrl': url.text.trim(), 'model': model.text.trim(), 'allowRemote': remote, if (key.text.isNotEmpty) 'apiKey': key.text}}));
  }
  WidgetsBinding.instance.addPostFrameCallback((_) { url.dispose(); model.dispose(); key.dispose(); });
}

// ───────────────────────────── backup ─────────────────────────────

class _Backup extends StatelessWidget {
  const _Backup(this.api);
  final MemoryApi api;

  Future<void> _export(BuildContext context) => memoryGuard(context, () async {
    final data = await api.call('export');
    final file = await platform.textDownload('codeaw-memory-${DateTime.now().toIso8601String().substring(0, 10)}.json', const JsonEncoder.withIndent('  ').convert(data), 'application/json');
    try { await platform.saveDownload(file); } finally { await file.dispose(); }
  });

  Future<void> _import(BuildContext context) async {
    final file = await openFile(acceptedTypeGroups: const [XTypeGroup(label: 'JSON', extensions: ['json'], mimeTypes: ['application/json'], uniformTypeIdentifiers: ['public.json'])]);
    if (file == null || !context.mounted) return;
    final r = await memoryGuard(context, () async => api.change('import', {'data': jsonDecode(await file.readAsString())}));
    if (r != null && context.mounted) _result(context, r);
  }

  void _result(BuildContext context, Json r) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('加入 ${r['imported']} 則，略過 ${r['skipped']} 則已存在的', '${r['imported']} added, ${r['skipped']} already there'))));

  @override
  Widget build(BuildContext context) {
    final can = api.canManage, backups = (api.status!['backups'] as List? ?? const []).cast<String>();
    return ContentScrollFrame(
      padding: const EdgeInsets.only(bottom: 40),
      builder: (context, padding) => _page(padding, [
        ListTile(leading: const Icon(Icons.file_download_outlined), title: Text(tr('匯出共享記憶', 'Export shared memories')), subtitle: Text(tr('包含內容、版本和來源；不含權限設定、對話和 Agent 自己的記憶', 'Contents, versions and sources; no permissions, chats or agents’ own memories')), enabled: can, onTap: () => _export(context)),
        ListTile(leading: const Icon(Icons.file_upload_outlined), title: Text(tr('匯入', 'Import')), subtitle: Text(tr('只加入缺少的記憶，不覆蓋現有內容和權限', 'Adds what is missing; nothing existing and no permission is changed')), enabled: can, onTap: () => _import(context)),
        _Section(tr('這台電腦上的備份', 'Backups on the computer'), text: tr('每天自動備份一次，資料庫損壞時會自動還原最新的一份。', 'Made once a day. The newest is restored automatically if the database is damaged.')),
        ListTile(leading: const Icon(Icons.add_rounded), title: Text(tr('立即備份', 'Back up now')), enabled: can, onTap: () => memoryGuard(context, () => api.change('backup'), done: tr('備份完成', 'Backed up'))),
        for (final name in backups)
          ListTile(leading: const Icon(Icons.inventory_2_outlined), title: Text(name.replaceFirst('memory-', '').replaceFirst('.json', '')), trailing: TextButton(onPressed: can ? () async {
            if (!await memoryConfirm(context, title: tr('從備份還原？', 'Restore from this backup?'), text: tr('會把備份裡有、但現在已經不在的記憶加回來。現有內容不變。', 'Memories in the backup that no longer exist are brought back. Existing ones stay as they are.'), action: tr('還原', 'Restore')) || !context.mounted) return;
            final r = await memoryGuard(context, () => api.change('restore', {'name': name}));
            if (r != null && context.mounted) _result(context, r);
          } : null, child: Text(tr('還原', 'Restore')))),
      ]),
    );
  }
}

// ───────────────────────────── access log ─────────────────────────────

class _AccessLog extends StatefulWidget {
  const _AccessLog(this.api);
  final MemoryApi api;

  @override
  State<_AccessLog> createState() => _AccessLogState();
}

class _AccessLogState extends State<_AccessLog> {
  @override
  Widget build(BuildContext context) => ContentScrollFrame(
    padding: EdgeInsets.zero,
    builder: (context, gutter) => Padding(
      padding: gutter,
      child: MemoryPagedList(
        load: (cursor) async {
          final records = jsonList((await widget.api.call('access', {'limit': 60, 'before': ?cursor}))['records']);
          return (items: [for (final r in records) MemoryEntry(r)], next: records.length < 60 ? null : records.last['id']);
        },
        itemBuilder: (e) => Padding(padding: const EdgeInsets.symmetric(horizontal: 16), child: MemoryAccessTile(e.json, showTitle: true)),
        empty: MemoryNote(icon: Icons.history_rounded, title: tr('還沒有紀錄', 'Nothing yet'), text: tr('Agent 或其他電腦讀取記憶後會列在這裡。', 'Reads by agents and other computers are listed here.')),
      ),
    ),
  );
}
