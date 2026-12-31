import 'dart:async';

import 'package:flutter/material.dart';

import '../../app_state.dart';
import '../../data/memory_api.dart';
import '../../util/i18n.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/widgets.dart';
import 'memory_editor.dart';
import 'memory_review.dart';
import 'memory_settings.dart';
import 'memory_widgets.dart';

/// Everything the agents remember and have talked about, in one place.
class MemoryCenterPage extends StatelessWidget {
  const MemoryCenterPage({super.key, this.tab, this.query});
  final String? tab;
  final String? query;
  static const tabs = ['search', 'shared', 'agents', 'review', 'manage'];

  @override
  Widget build(BuildContext context) {
    final api = AppScope.of(context).memory;
    if (api == null) return const SizedBox.shrink();
    return ListenableBuilder(
      listenable: Listenable.merge([api, api.client]),
      builder: (context, _) {
        final title = Text(tr('記憶中心', 'Memory Center'));
        if (!api.supported) {
          return Scaffold(
            appBar: AppBar(title: title),
            body: Column(children: [
              const ConnectionBanner(),
              Expanded(
                child: api.client.isOnline
                    ? MemoryNote(icon: Icons.system_update_alt_rounded, title: tr('這台電腦還沒有記憶中心', 'No Memory Center on this computer'), text: tr('更新電腦上的 Codeaw 後就能使用。', 'Update Codeaw on the computer to use it.'))
                    : MemoryNote(icon: Icons.cloud_off_rounded, title: tr('尚未連上電腦', 'Not connected'), text: tr('連線後才能搜尋和管理記憶。', 'Memories are searched and managed on the computer.'), action: tr('重試', 'Try again'), onAction: api.client.reconnectNow),
              ),
            ]),
          );
        }
        return DefaultTabController(
          length: tabs.length,
          initialIndex: tabs.indexOf(tab ?? 'search').clamp(0, tabs.length - 1),
          child: Scaffold(
            appBar: AppBar(
              title: title,
              bottom: TabBar(
                isScrollable: true,
                tabAlignment: TabAlignment.start,
                tabs: [
                  Tab(text: tr('搜尋', 'Search')),
                  Tab(text: tr('共享記憶', 'Shared')),
                  Tab(text: tr('Agent 的記憶', "Agents' own")),
                  Tab(child: Badge(isLabelVisible: api.pending > 0, label: Text('${api.pending}'), offset: const Offset(14, -4), child: Text(tr('待審核', 'Review')))),
                  Tab(text: tr('管理', 'Manage')),
                ],
              ),
            ),
            body: Column(children: [
              const ConnectionBanner(),
              if (api.status?['recovered'] != null)
                _Strip(api.status!['recovered'] == 'damaged-restored'
                    ? tr('記憶資料庫曾損壞，已從備份還原。', 'The memory database was damaged and has been restored from a backup.')
                    : tr('記憶資料庫曾損壞且沒有備份可還原。受損檔案仍保留在電腦上，分享範圍已改為「各自獨立」。', 'The memory database was damaged and there was no backup. The damaged file is kept, and sharing was set to Isolated.')),
              if (api.status != null && !api.enabled) _Strip(tr('記憶功能已關閉，Agent 無法使用記憶。可在「管理」重新開啟。', 'Memory is turned off for agents. Turn it on under Manage.')),
              Expanded(
                child: TabBarView(children: [
                  MemorySearchView(api: api, initialQuery: query),
                  _SharedTab(api: api),
                  _NativeTab(api: api),
                  MemoryReviewTab(api: api),
                  MemoryManageTab(api: api),
                ]),
              ),
            ]),
          ),
        );
      },
    );
  }
}

class _Strip extends StatelessWidget {
  const _Strip(this.text);
  final String text;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.secondaryContainer,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
        child: Row(children: [
          Icon(Icons.info_outline_rounded, size: 16, color: scheme.onSecondaryContainer),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: TextStyle(fontSize: 12.5, color: scheme.onSecondaryContainer))),
        ]),
      ),
    );
  }
}

/// Reloads a list when the bridge says something changed.
mixin _Reloads<T extends StatefulWidget> on State<T> {
  final list = GlobalKey<MemoryPagedListState>();
  MemoryApi get memory;
  late int _seen = memory.revision;

  @override
  void initState() {
    super.initState();
    memory.addListener(_changed);
  }

  void _changed() {
    if (_seen == memory.revision) return;
    _seen = memory.revision;
    list.currentState?.reload();
  }

  @override
  void dispose() {
    memory.removeListener(_changed);
    super.dispose();
  }
}

// ───────────────────────────── search ─────────────────────────────

class MemorySearchView extends StatefulWidget {
  const MemorySearchView({super.key, required this.api, this.initialQuery, this.agent, this.selected, this.onSelect, this.autofocus = false});
  final MemoryApi api;
  final String? initialQuery;
  final String? agent;

  /// With [onSelect], entries are chosen instead of opened.
  final Set<String>? selected;
  final ValueChanged<MemoryEntry>? onSelect;
  final bool autofocus;

  @override
  State<MemorySearchView> createState() => _MemorySearchViewState();
}

class _MemorySearchViewState extends State<MemorySearchView> with _Reloads, AutomaticKeepAliveClientMixin {
  late final _text = TextEditingController(text: widget.initialQuery);
  late String _query = widget.initialQuery?.trim() ?? '';
  late String? _agent = widget.agent;
  String? _kind, _project, _bridge, _since, _source;
  List<Json> _bridgeNotes = const [];
  Timer? _typing;

  @override
  MemoryApi get memory => widget.api;
  @override
  bool get wantKeepAlive => true;

  @override
  void dispose() {
    _typing?.cancel();
    _text.dispose();
    super.dispose();
  }

  void _search(String value) {
    _typing?.cancel();
    final query = value.trim();
    if (query != _query) setState(() => _query = query);
  }

  Future<MemoryPage> _load(Object? cursor) async {
    if (_query.isEmpty) {
      // Without words this is a browser for past chats.
      final offset = cursor as int? ?? 0;
      final days = {'1d': 1, '7d': 7, '30d': 30, '365d': 365}[_since];
      final r = await widget.api.call('list', {
        'view': 'conversations', 'offset': offset, 'limit': 40, 'agent': ?_agent, 'project': ?_project,
        if (days != null) 'since': DateTime.now().subtract(Duration(days: days)).millisecondsSinceEpoch,
      });
      return (items: [for (final j in jsonList(r['items'])) MemoryEntry(j)], next: r['next']);
    }
    final r = await widget.api.call('search', {
      'query': _query, 'kind': ?_kind, 'agent': ?_agent, 'project': ?_project, 'bridge': ?_bridge, 'since': ?_since, 'source': ?_source, 'limit': 20, 'cursor': ?(cursor as String?),
    });
    final notes = [for (final b in jsonList(r['bridges'])) if (b['status'] != 'ok') b];
    if (mounted && '$notes' != '$_bridgeNotes') WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) setState(() => _bridgeNotes = notes); });
    return (items: [for (final j in jsonList(r['results'])) MemoryEntry(j)], next: r['nextCursor']);
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final api = widget.api, scheme = Theme.of(context).colorScheme;
    final state = (api.status?['index'] as Map?)?.cast<String, dynamic>() ?? {};
    final pending = (state['pending'] as num?)?.toInt() ?? 0;
    final linked = [for (final b in api.bridges) if (b['memory'] == true) b];
    void set(VoidCallback change) => setState(change);
    return ContentScrollFrame(
      padding: EdgeInsets.zero,
      builder: (context, gutter) => Padding(
        padding: gutter,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
            child: SearchBar(
              controller: _text,
              autoFocus: widget.autofocus,
              elevation: const WidgetStatePropertyAll(0),
              hintText: tr('搜尋所有 Agent 的記憶和對話', 'Search memories and chats of all agents'),
              leading: const Padding(padding: EdgeInsets.only(left: 8), child: Icon(Icons.search_rounded)),
              trailing: [
                if (_query.isNotEmpty)
                  IconButton(tooltip: tr('清除', 'Clear'), icon: const Icon(Icons.close_rounded), onPressed: () { _text.clear(); _search(''); }),
              ],
              textInputAction: TextInputAction.search,
              onSubmitted: _search,
              onChanged: (v) {
                _typing?.cancel();
                // While an input method is composing, the text is not a word yet.
                if (_text.value.composing.isValid && !_text.value.composing.isCollapsed) return;
                _typing = Timer(const Duration(milliseconds: 350), () { if (mounted) _search(v); });
              },
            ),
          ),
          SizedBox(
            height: 48,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 16),
              children: [
                for (final chip in [
                  if (_query.isNotEmpty) MemoryFilter(label: tr('類型', 'Kind'), value: _kind, options: {'memory': tr('只看記憶', 'Memories only'), 'conversation': tr('只看對話', 'Chats only')}, onChanged: (v) => set(() => _kind = v)),
                  MemoryFilter(label: 'Agent', value: _agent, options: {for (final a in api.agents) '${a['id']}': '${a['name']}'}, onChanged: (v) => set(() => _agent = v)),
                  if (api.projects.isNotEmpty) MemoryFilter(label: tr('專案', 'Project'), value: _project, options: {for (final p in api.projects.take(60)) '${p['key']}': '${p['name']}'}, onChanged: (v) => set(() => _project = v)),
                  MemoryFilter(label: tr('時間', 'Time'), value: _since, options: {'1d': tr('一天內', 'Past day'), '7d': tr('一週內', 'Past week'), '30d': tr('一個月內', 'Past month'), '365d': tr('一年內', 'Past year')}, onChanged: (v) => set(() => _since = v)),
                  if (_query.isNotEmpty && linked.isNotEmpty) MemoryFilter(label: tr('電腦', 'Computer'), value: _bridge, options: {'local': tr('只有這台', 'This one only'), for (final b in linked) '${b['bridgeId']}': '${b['name']}'}, onChanged: (v) => set(() => _bridge = v)),
                  if (_query.isNotEmpty) MemoryFilter(label: tr('來源', 'Source'), value: _source, options: {'codeaw': tr('Codeaw 共享記憶', 'Codeaw shared'), for (final s in api.sources) if ((s['entries'] as num? ?? 0) > 0) '${s['id']}': '${s['name']}'}, onChanged: (v) => set(() => _source = v)),
                ]) Padding(padding: const EdgeInsets.only(right: 8), child: Center(child: chip)),
              ],
            ),
          ),
          if (pending > 0)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
              child: Text(tr('正在建立索引，還有 $pending 個對話搜尋不到', 'Indexing; $pending chats are not searchable yet'), style: TextStyle(fontSize: 12, color: scheme.outline)),
            ),
          for (final b in _query.isEmpty ? const <Json>[] : _bridgeNotes)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
              child: Text(tr('${b['bridge']} 沒有回應，結果不含那台電腦', '${b['bridge']} did not answer; its results are missing'), style: TextStyle(fontSize: 12, color: scheme.warning)),
            ),
          Expanded(
            child: MemoryPagedList(
              key: ValueKey([_query, _agent, _kind, _project, _bridge, _since, _source].join('|')),
              padding: const EdgeInsets.only(top: 4, bottom: 32),
              load: _load,
              itemBuilder: widget.onSelect == null ? null : (e) => MemoryTile(e, selected: widget.selected!.contains(e.baseRef), onTap: () => widget.onSelect!(e)),
              empty: _query.isEmpty
                  ? MemoryNote(icon: Icons.forum_outlined, title: tr('還沒有對話', 'No chats yet'), text: tr('Agent 的對話建立索引後會出現在這裡。', 'Chats appear here once they are indexed.'))
                  : MemoryNote(icon: Icons.search_off_rounded, title: tr('找不到「$_query」', 'Nothing found for “$_query”'), text: tr('換個關鍵字，或放寬上面的篩選。', 'Try other words or fewer filters.')),
            ),
          ),
        ]),
      ),
    );
  }
}

// ───────────────────────────── shared memories ─────────────────────────────

class _SharedTab extends StatefulWidget {
  const _SharedTab({required this.api});
  final MemoryApi api;

  @override
  State<_SharedTab> createState() => _SharedTabState();
}

class _SharedTabState extends State<_SharedTab> with _Reloads, AutomaticKeepAliveClientMixin {
  String _view = 'shared';
  String? _agent, _project, _scope;

  @override
  MemoryApi get memory => widget.api;
  @override
  bool get wantKeepAlive => true;

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final api = widget.api, counts = api.counts;
    int count(String key) => (counts[key] as num?)?.toInt() ?? 0;
    return Scaffold(
      backgroundColor: Colors.transparent,
      floatingActionButton: _view != 'shared' ? null : FloatingActionButton.extended(
        heroTag: null,
        icon: const Icon(Icons.add_rounded),
        label: Text(tr('新增記憶', 'New memory')),
        onPressed: () => showMemoryEditor(context, api),
      ),
      body: ContentScrollFrame(
        padding: EdgeInsets.zero,
        builder: (context, gutter) => Padding(
          padding: gutter,
          child: Column(children: [
            SizedBox(
              height: 56,
              child: ListView(scrollDirection: Axis.horizontal, padding: const EdgeInsets.symmetric(horizontal: 16), children: [
                for (final chip in [
                  MemoryFilter(label: tr('使用中 ${count('active')}', 'Active ${count('active')}'), value: _view == 'shared' ? null : _view,
                    options: {'archived': tr('已封存 ${count('archived')}', 'Archived ${count('archived')}'), 'deleted': tr('垃圾桶 ${count('deleted')}', 'Trash ${count('deleted')}')},
                    onChanged: (v) => setState(() => _view = v ?? 'shared')),
                  MemoryFilter(label: tr('範圍', 'Scope'), value: _scope, options: {for (final s in ['project', 'shared', 'personal', 'agent', 'session']) s: scopeLabel(s)}, onChanged: (v) => setState(() => _scope = v)),
                  if (api.projects.isNotEmpty) MemoryFilter(label: tr('專案', 'Project'), value: _project, options: {for (final p in api.projects.take(60)) '${p['key']}': '${p['name']}'}, onChanged: (v) => setState(() => _project = v)),
                  MemoryFilter(label: tr('建立者', 'Author'), value: _agent, options: {'user': tr('我', 'Me'), for (final a in api.agents) '${a['id']}': '${a['name']}'}, onChanged: (v) => setState(() => _agent = v)),
                  ActionChip(avatar: const Icon(Icons.compare_arrows_rounded, size: 16), label: Text(tr('找重複', 'Find duplicates')), onPressed: () => showMemoryDuplicates(context, api)),
                ]) Padding(padding: const EdgeInsets.only(right: 8), child: Center(child: chip)),
              ]),
            ),
            Expanded(
              child: MemoryPagedList(
                key: list,
                load: (cursor) async {
                  final r = await api.call('list', {'view': _view, 'agent': ?_agent, 'project': ?_project, 'scope': ?_scope, 'offset': cursor as int? ?? 0, 'limit': 50});
                  return (items: [for (final j in jsonList(r['items'])) MemoryEntry(j)], next: r['next']);
                },
                empty: _view != 'shared'
                    ? MemoryNote(icon: Icons.inbox_outlined, title: tr('這裡是空的', 'Nothing here'))
                    : MemoryNote(icon: Icons.lightbulb_outline_rounded, title: tr('還沒有共享記憶', 'No shared memories yet'),
                        text: tr('Agent 工作時會把決策、解法和踩過的坑存在這裡，其他 Agent 之後就能用。你也可以自己新增。', 'Agents save decisions, solutions and dead ends here for each other. You can add your own.')),
              ),
            ),
          ]),
        ),
      ),
    );
  }

  @override
  void setState(VoidCallback fn) {
    super.setState(fn);
    WidgetsBinding.instance.addPostFrameCallback((_) => list.currentState?.reload());
  }
}

// ───────────────────────────── the agents' own memories ─────────────────────────────

class _NativeTab extends StatefulWidget {
  const _NativeTab({required this.api});
  final MemoryApi api;

  @override
  State<_NativeTab> createState() => _NativeTabState();
}

class _NativeTabState extends State<_NativeTab> with _Reloads, AutomaticKeepAliveClientMixin {
  String? _source, _project;

  @override
  MemoryApi get memory => widget.api;
  @override
  bool get wantKeepAlive => true;

  void _set(VoidCallback change) {
    setState(change);
    WidgetsBinding.instance.addPostFrameCallback((_) => list.currentState?.reload());
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final api = widget.api;
    return ContentScrollFrame(
      padding: EdgeInsets.zero,
      builder: (context, gutter) => Padding(
        padding: gutter,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          SizedBox(
            height: 56,
            child: ListView(scrollDirection: Axis.horizontal, padding: const EdgeInsets.symmetric(horizontal: 16), children: [
              for (final chip in [
                MemoryFilter(label: tr('來源', 'Source'), value: _source, options: {for (final s in api.sources) if ((s['entries'] as num? ?? 0) > 0) '${s['id']}': '${s['name']} ${s['entries']}'}, onChanged: (v) => _set(() => _source = v)),
                if (api.projects.isNotEmpty) MemoryFilter(label: tr('專案', 'Project'), value: _project, options: {for (final p in api.projects.take(60)) '${p['key']}': '${p['name']}'}, onChanged: (v) => _set(() => _project = v)),
              ]) Padding(padding: const EdgeInsets.only(right: 8), child: Center(child: chip)),
            ]),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
            child: Text(tr('由各 Agent 自己保存，Codeaw 只讀取，不會修改。', 'Kept by each agent itself. Codeaw reads them and never changes them.'), style: TextStyle(fontSize: 12.5, color: Theme.of(context).colorScheme.onSurfaceVariant)),
          ),
          Expanded(
            child: MemoryPagedList(
              key: list,
              padding: const EdgeInsets.only(bottom: 32),
              load: (cursor) async {
                final r = await api.call('list', {'view': 'native', 'source': ?_source, 'project': ?_project, 'offset': cursor as int? ?? 0, 'limit': 50});
                return (items: [for (final j in jsonList(r['items'])) MemoryEntry({...j, 'kind': 'native_memory'})], next: r['next']);
              },
              empty: MemoryNote(icon: Icons.menu_book_outlined, title: tr('沒有找到 Agent 的記憶', 'No agent memories found'), text: tr('在「管理 › 記憶來源」查看支援的 Agent，或加入自己的資料夾。', 'See supported agents or add your own folder under Manage › Sources.')),
            ),
          ),
        ]),
      ),
    );
  }
}
