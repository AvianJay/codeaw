import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/memory_api.dart';
import '../../data/session_controller.dart';
import '../../util/i18n.dart';
import '../common/adaptive.dart';
import '../common/widgets.dart';
import 'memory_editor.dart';
import 'memory_page.dart';
import 'memory_widgets.dart';

/// Chooses memories and past chats to give to an agent with the next message.
Future<List<MemoryEntry>?> showMemoryPicker(BuildContext context, {List<MemoryEntry> selected = const []}) {
  final api = AppScope.read(context).memory!;
  return showAdaptiveSheet<List<MemoryEntry>>(context: context, builder: (_) => _Picker(api: api, selected: selected));
}

class _Picker extends StatefulWidget {
  const _Picker({required this.api, required this.selected});
  final MemoryApi api;
  final List<MemoryEntry> selected;

  @override
  State<_Picker> createState() => _PickerState();
}

class _PickerState extends State<_Picker> {
  late final _chosen = {for (final e in widget.selected) e.baseRef: e};

  @override
  Widget build(BuildContext context) => SizedBox(
    height: MediaQuery.sizeOf(context).height * .85,
    child: Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 12, 0),
          child: Text(tr('附加記憶', 'Attach memories'), style: Theme.of(context).textTheme.titleLarge),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 2, 20, 0),
          child: Text(tr('選取的內容會隨下一則訊息交給 Agent，只限這一次。', 'What you choose goes to the agent with your next message, this once.'), style: TextStyle(fontSize: 13, color: Theme.of(context).colorScheme.onSurfaceVariant)),
        ),
        Expanded(
          child: MemorySearchView(
            api: widget.api,
            selected: _chosen.keys.toSet(),
            onSelect: (e) => setState(() {
              if (_chosen.remove(e.baseRef) != null) return;
              if (_chosen.length < 10) _chosen[e.baseRef] = e;
            }),
          ),
        ),
        SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
            child: FilledButton(onPressed: () => Navigator.pop(context, _chosen.values.toList()), child: Text(_chosen.isEmpty ? tr('不附加', 'Attach nothing') : tr('附加 ${_chosen.length} 項', 'Attach ${_chosen.length}'))),
          ),
        ),
      ]),
    ),
  );
}

/// Selectable message text whose selection menu can also save it as a memory. A long press on
/// text always starts a selection, so this menu is where people look for actions.
class MemorySelectionArea extends StatefulWidget {
  const MemorySelectionArea({super.key, required this.child, required this.text, this.controller});
  final Widget child;

  /// The whole message, used when only a word of it is selected.
  final String text;
  final SessionController? controller;

  @override
  State<MemorySelectionArea> createState() => _MemorySelectionAreaState();
}

class _MemorySelectionAreaState extends State<MemorySelectionArea> {
  String _selected = '';

  @override
  Widget build(BuildContext context) => SelectionArea(
    onSelectionChanged: (content) => _selected = content?.plainText.trim() ?? '',
    contextMenuBuilder: (menu, region) {
      final controller = widget.controller;
      final passage = _selected.length > 20 ? _selected : widget.text;
      void run(Future<void> Function() action) {
        region.hideToolbar();
        unawaited(action());
      }
      return AdaptiveTextSelectionToolbar.buttonItems(
        anchors: region.contextMenuAnchors,
        buttonItems: [
          ...region.contextMenuButtonItems,
          if (controller != null && controller.client.supportsMemory) ...[
            ContextMenuButtonItem(label: tr('存成記憶', 'Save as memory'), onPressed: () => run(() => saveMessageAsMemory(context, controller, passage))),
            ContextMenuButtonItem(label: tr('搜尋相關記憶', 'Related memories'), onPressed: () => run(() async => searchRelated(context, _selected.isEmpty ? passage : _selected))),
          ],
        ],
      );
    },
    child: widget.child,
  );
}

void searchRelated(BuildContext context, String text) {
  final words = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  context.push(Uri(path: '/memory', queryParameters: {'q': words.length > 160 ? words.substring(0, 160) : words}).toString());
}

Future<void> saveMessageAsMemory(BuildContext context, SessionController controller, String text) async {
  final api = AppScope.read(context).memory;
  if (api == null) return;
  if (api.status == null) await api.refresh();
  final project = await projectOf(api, controller.sessionId);
  if (!context.mounted) return;
  final saved = await showMemoryEditor(context, api, body: text, project: project?.$1, projectName: project?.$2, sources: ['conv:${controller.sessionId}']);
  if (saved != null && context.mounted) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('已存成記憶', 'Saved as memory')), action: SnackBarAction(label: tr('查看', 'View'), onPressed: () => context.push(memoryItemRoute('${saved['id']}')))));
  }
}

/// What can be done with a message in a chat.
Future<void> showMessageMenu(BuildContext context, SessionController controller, String text) async {
  void copy() {
    Clipboard.setData(ClipboardData(text: text));
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('已複製訊息', 'Message copied')), duration: const Duration(seconds: 1)));
  }
  if (!controller.client.supportsMemory) return copy();
  final action = await showAdaptiveSheet<String>(
    context: context,
    builder: (ctx) => SafeArea(
      child: ListView(shrinkWrap: true, children: [
        ListTile(leading: const Icon(Icons.copy_rounded), title: Text(tr('複製訊息', 'Copy message')), onTap: () => Navigator.pop(ctx, 'copy')),
        ListTile(leading: const Icon(Icons.bookmark_add_outlined), title: Text(tr('存成記憶', 'Save as memory')), subtitle: Text(tr('讓其他 Agent 之後也能用', 'So that other agents can use it later')), onTap: () => Navigator.pop(ctx, 'save')),
        ListTile(leading: const Icon(Icons.manage_search_rounded), title: Text(tr('搜尋相關記憶和對話', 'Search related memories and chats')), onTap: () => Navigator.pop(ctx, 'search')),
      ]),
    ),
  );
  if (action == null || !context.mounted) return;
  switch (action) {
    case 'copy': copy();
    case 'search': searchRelated(context, text);
    case 'save': await saveMessageAsMemory(context, controller, text);
  }
}

/// The project the bridge files a chat under, which only it can tell.
Future<(String, String)?> projectOf(MemoryApi api, String sessionId) async {
  try {
    final item = await api.call('read', {'id': 'conv:$sessionId', 'maxTokens': 200});
    final key = item['projectKey'] as String?;
    return key == null ? null : (key, '${item['project'] ?? key}');
  } catch (_) {
    return null;
  }
}

/// The memories one answer drew on.
Future<void> showUsedMemories(BuildContext context, List<Json> items) => showAdaptiveSheet<void>(
  context: context,
  builder: (ctx) => SafeArea(
    child: ListView(
      shrinkWrap: true,
      padding: const EdgeInsets.only(bottom: 12),
      children: [
        Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 4), child: Text(tr('這次回覆參考的記憶', 'What this answer drew on'), style: Theme.of(ctx).textTheme.titleLarge)),
        for (final i in items)
          ListTile(
            leading: Icon('${i['kind']}' == 'conversation' ? Icons.forum_outlined : '${i['kind']}' == 'native_memory' ? Icons.menu_book_outlined : Icons.lightbulb_outline_rounded),
            title: Text('${i['title'] ?? ''}', maxLines: 2, overflow: TextOverflow.ellipsis),
            subtitle: Text([
              '${i['agent'] ?? ''}', if (i['bridge'] != null) '${i['bridge']}',
              switch ('${i['how']}') { 'recall' => tr('自動提供', 'Offered automatically'), 'picked' => tr('你附加的', 'Attached by you'), 'read' => tr('讀過全文', 'Read in full'), 'handoff' => tr('讀過交接資料', 'Read the handoff'), _ => tr('出現在搜尋結果', 'Seen in search results') },
            ].where((s) => s.isNotEmpty).join(' · ')),
            trailing: const Icon(Icons.chevron_right_rounded),
            onTap: () {
              Navigator.pop(ctx);
              context.push(memoryItemRoute('${i['ref']}'));
            },
          ),
      ],
    ),
  ),
);

/// Starts a chat with another agent that begins with everything known about this one. The
/// message is only written into the new chat, so the user can still change it.
Future<void> showMemoryHandoff(BuildContext context, {required String ref, required String title, required String cwd}) async {
  final state = AppScope.read(context);
  final client = state.client;
  if (client == null) return;
  final remote = ref.startsWith('b_');
  final from = RegExp(r'conv:([^:]+):').firstMatch(ref)?.group(1);
  final note = TextEditingController();
  final agent = await showAdaptiveSheet<String>(
    context: context,
    builder: (ctx) => Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(ctx).bottom),
      child: SafeArea(
        child: ListView(shrinkWrap: true, padding: const EdgeInsets.only(bottom: 12), children: [
          Padding(padding: const EdgeInsets.symmetric(horizontal: 20), child: Text(tr('交給誰接手？', 'Who takes over?'), style: Theme.of(ctx).textTheme.titleLarge)),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
            child: Text(
              remote || cwd.isEmpty
                  ? tr('會開一個不綁定專案的新對話，並附上目標、進度、決策和最近的訊息。', 'Opens a new chat without a project, with the goal, status, decisions and latest messages attached.')
                  : tr('會在同一個資料夾開新對話，並附上目標、進度、決策和最近的訊息。', 'Opens a new chat in the same folder, with the goal, status, decisions and latest messages attached.'),
              style: TextStyle(color: Theme.of(ctx).colorScheme.onSurfaceVariant),
            ),
          ),
          Padding(padding: const EdgeInsets.fromLTRB(20, 4, 20, 8), child: TextField(controller: note, minLines: 1, maxLines: 4, decoration: InputDecoration(labelText: tr('補充說明（可留空）', 'Anything to add (optional)')))),
          for (final a in client.agents)
            ListTile(leading: AgentAvatar(agentId: a.id, label: a.name), title: Text(a.name), subtitle: a.id == from ? Text(tr('原本的 Agent', 'Did the work so far')) : null, enabled: a.status != 'error', onTap: () => Navigator.pop(ctx, a.id)),
        ]),
      ),
    ),
  );
  final extra = note.text.trim();
  WidgetsBinding.instance.addPostFrameCallback((_) => note.dispose());
  if (agent == null || !context.mounted) return;
  final projectless = remote || cwd.isEmpty;
  final opened = await memoryGuard(context, () async {
    if (projectless && !client.supportsProjectless) throw StateError(tr('這台電腦需要更新才能開不綁定專案的對話', 'Update this computer to open chats without a project'));
    final r = await client.request('session/new', {'cwd': projectless ? '' : cwd, 'mcpServers': const [], '_meta': {'codeaw': {'agentId': agent, if (projectless) 'projectless': true}}}) as Map<String, dynamic>;
    return state.hub!.adopt(r['sessionId'] as String, projectless ? '' : cwd, r);
  });
  if (opened == null || !context.mounted) return;
  opened
    ..draft = [tr('接手「$title」：先確認目前狀態，再繼續未完成的部分。', 'Take over “$title”: check its current state, then continue what is unfinished.'), if (extra.isNotEmpty) extra].join('\n')
    ..memories.add(MemoryEntry({'ref': ref, 'title': title, 'agent': from ?? '', 'kind': 'conversation'}));
  await state.sessions?.refresh();
  if (!context.mounted) return;
  final route = '${state.routeForSession(opened.sessionId)}&cwd=${Uri.encodeQueryComponent(opened.cwd)}';
  useWideLayout(context) ? context.go(route) : context.push(route);
}
