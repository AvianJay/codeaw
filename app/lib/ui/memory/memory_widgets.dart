import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../acp/jsonrpc.dart';
import '../../app_state.dart';
import '../../data/memory_api.dart';
import '../../util/i18n.dart';
import '../common/app_theme.dart';
import '../common/error_text.dart';
import '../common/widgets.dart';

String memoryAgo(DateTime? t) {
  if (t == null) return '';
  final d = DateTime.now().difference(t);
  if (d.inMinutes < 1) return tr('剛剛', 'just now');
  if (d.inHours < 1) return tr('${d.inMinutes} 分鐘前', '${d.inMinutes}m ago');
  if (d.inDays < 1) return tr('${d.inHours} 小時前', '${d.inHours}h ago');
  if (d.inDays < 7) return tr('${d.inDays} 天前', '${d.inDays}d ago');
  return '${t.year}/${t.month}/${t.day}';
}

String scopeLabel(String scope) => switch (scope) {
  'personal' => tr('關於我', 'About me'),
  'agent' => tr('單一 Agent', 'One agent'),
  'project' => tr('專案', 'Project'),
  'session' => tr('單一對話', 'One chat'),
  'shared' => tr('所有專案', 'All projects'),
  'global' => tr('全域', 'Global'),
  _ => scope,
};

String typeLabel(String type) => switch (type) {
  'preference' => tr('偏好', 'Preference'),
  'decision' => tr('決策', 'Decision'),
  'solution' => tr('解法', 'Solution'),
  'failure' => tr('失敗經驗', 'Failed attempt'),
  'environment' => tr('環境', 'Environment'),
  'progress' => tr('進度', 'Progress'),
  'howto' => tr('做法', 'How-to'),
  'event' => tr('事件', 'Event'),
  'fact' => tr('事實', 'Fact'),
  'profile' => tr('使用者資料', 'Profile'),
  'project' => tr('專案', 'Project'),
  _ => type,
};
const memoryTypes = ['fact', 'decision', 'solution', 'failure', 'preference', 'environment', 'progress', 'howto', 'event'];

String memoryError(Object error) {
  if (error is RpcError && error.code == RpcError.methodNotFound) {
    return tr('這台電腦的 Codeaw 還不支援記憶中心，請先更新。', 'Codeaw on this computer does not support the Memory Center yet. Update it first.');
  }
  return errorText(error is RpcError ? error.message.replaceFirst('Invalid params: ', '') : '$error');
}

/// Runs a change; failures become a message instead of an exception.
Future<T?> memoryGuard<T>(BuildContext context, Future<T> Function() run, {String? done}) async {
  final messenger = ScaffoldMessenger.of(context);
  try {
    final value = await run();
    if (done != null) messenger.showSnackBar(SnackBar(content: Text(done)));
    return value;
  } catch (e) {
    messenger.showSnackBar(SnackBar(content: Text(memoryError(e))));
    return null;
  }
}

Future<bool> memoryConfirm(BuildContext context, {required String title, required String text, required String action, bool danger = false}) async =>
    await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(title),
        content: Text(text),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: Text(tr('取消', 'Cancel'))),
          FilledButton(
            style: danger ? FilledButton.styleFrom(backgroundColor: Theme.of(ctx).colorScheme.error, foregroundColor: Theme.of(ctx).colorScheme.onError) : null,
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(action),
          ),
        ],
      ),
    ) ??
    false;

String memoryItemRoute(String ref) => Uri(path: '/memory/item', queryParameters: {'id': ref}).toString();

/// Opens the chat a memory came from, on whichever computer it is.
Future<void> openMemoryChat(BuildContext context, {required String sessionId, String cwd = '', String? bridgeId}) async {
  final state = AppScope.read(context);
  if (bridgeId != null && bridgeId != state.client?.host.bridgeId) {
    final host = state.hosts.where((h) => h.bridgeId == bridgeId).firstOrNull;
    if (host == null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('這個 App 沒有那台電腦的權限，只能在這裡看內容。', 'This app has no access to that computer; the text can only be read here.'))));
      return;
    }
    await state.openBridgeSession(bridgeId, sessionId);
    return;
  }
  final route = state.routeForSession(sessionId);
  context.push(cwd.isEmpty || !route.startsWith('/session') ? route : '$route&cwd=${Uri.encodeQueryComponent(cwd)}');
}

class MemoryChip extends StatelessWidget {
  const MemoryChip(this.text, {super.key, this.icon, this.color});
  final String text;
  final IconData? icon;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final tint = color ?? scheme.onSurfaceVariant;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(color: tint.withValues(alpha: .1), borderRadius: BorderRadius.circular(CodeawRadii.xs)),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        if (icon != null) ...[Icon(icon, size: 12, color: tint), const SizedBox(width: 3)],
        Flexible(child: Text(text, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11.5, height: 1.3, color: tint))),
      ]),
    );
  }
}

/// A memory or conversation in any list.
class MemoryTile extends StatelessWidget {
  const MemoryTile(this.entry, {super.key, this.onTap, this.selected, this.trailing});
  final MemoryEntry entry;
  final VoidCallback? onTap;

  /// Shows a check box when not null.
  final bool? selected;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final e = entry;
    final icon = switch (e.kind) {
      'conversation' => Icons.forum_outlined,
      'native_memory' => Icons.menu_book_outlined,
      _ => Icons.lightbulb_outline_rounded,
    };
    return InkWell(
      onTap: onTap ?? () => context.push(memoryItemRoute(e.ref)),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Stack(clipBehavior: Clip.none, children: [
            e.agent == 'user' || e.agent.isEmpty
                ? CircleAvatar(radius: 16, backgroundColor: scheme.surfaceContainerHighest, child: Icon(Icons.person_outline_rounded, size: 18, color: scheme.onSurfaceVariant))
                : AgentAvatar(agentId: e.agent, label: e.agentName),
            Positioned(
              right: -5,
              bottom: -5,
              child: DecoratedBox(
                decoration: BoxDecoration(color: scheme.surface, shape: BoxShape.circle),
                child: Padding(padding: const EdgeInsets.all(2), child: Icon(icon, size: 13, color: scheme.onSurfaceVariant)),
              ),
            ),
          ]),
          const SizedBox(width: 14),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(e.title, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15, height: 1.35, fontWeight: FontWeight.w600)),
              if (e.excerpt.isNotEmpty && e.excerpt != e.title)
                Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Text(e.excerpt, maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13.5, height: 1.45, color: scheme.onSurfaceVariant)),
                ),
              const SizedBox(height: 7),
              Wrap(spacing: 5, runSpacing: 5, crossAxisAlignment: WrapCrossAlignment.center, children: [
                if (e.pinned) MemoryChip(tr('釘選', 'Pinned'), icon: Icons.push_pin_outlined, color: scheme.primary),
                if (e.project.isNotEmpty) MemoryChip(e.project, icon: Icons.folder_outlined) else if (e.isShared && e.scope.isNotEmpty) MemoryChip(scopeLabel(e.scope)),
                if (e.isShared && e.type.isNotEmpty && e.type != 'fact') MemoryChip(typeLabel(e.type)),
                if (e.bridge != null) MemoryChip(e.bridge!, icon: Icons.computer_rounded, color: scheme.tertiary),
                if (e.json['cached'] == true) MemoryChip(tr('副本', 'Copy'), icon: Icons.offline_pin_outlined),
                if (e.archived) MemoryChip(tr('已封存', 'Archived'), icon: Icons.archive_outlined),
                if (e.json['form'] == 'summary') MemoryChip(tr('自動摘要', 'Auto summary')),
                Text([if (e.agent != 'user') e.agentName, memoryAgo(e.updated)].where((s) => s.isNotEmpty).join(' · '), style: TextStyle(fontSize: 12, color: scheme.outline)),
              ]),
            ]),
          ),
          if (selected != null) Checkbox(value: selected, onChanged: (_) => onTap?.call()),
          ?trailing,
        ]),
      ),
    );
  }
}

/// What a screen says when it has nothing to list.
class MemoryNote extends StatelessWidget {
  const MemoryNote({super.key, required this.icon, required this.title, this.text, this.action, this.onAction});
  final IconData icon;
  final String title;
  final String? text;
  final String? action;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(32),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 380),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Icon(icon, size: 36, color: scheme.outline),
            const SizedBox(height: 12),
            Text(title, textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleMedium),
            if (text != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text(text!, textAlign: TextAlign.center, style: TextStyle(height: 1.5, color: scheme.onSurfaceVariant))),
            if (action != null) Padding(padding: const EdgeInsets.only(top: 16), child: FilledButton.tonal(onPressed: onAction, child: Text(action!))),
          ]),
        ),
      ),
    );
  }
}

typedef MemoryPage = ({List<MemoryEntry> items, Object? next});

/// A list that loads its next page when its end comes into view.
class MemoryPagedList extends StatefulWidget {
  const MemoryPagedList({super.key, required this.load, required this.empty, this.header, this.itemBuilder, this.padding = const EdgeInsets.only(bottom: 88)});

  /// [cursor] is null for the first page, then what the previous one returned as `next`.
  final Future<MemoryPage> Function(Object? cursor) load;
  final Widget empty;
  final Widget? header;
  final Widget Function(MemoryEntry entry)? itemBuilder;
  final EdgeInsets padding;

  @override
  State<MemoryPagedList> createState() => MemoryPagedListState();
}

class MemoryPagedListState extends State<MemoryPagedList> {
  final _items = <MemoryEntry>[];
  Object? _next, _error;
  bool _loading = false, _loaded = false;
  int _run = 0;

  @override
  void initState() {
    super.initState();
    reload();
  }

  /// Keeps what is shown until the new first page is there.
  Future<void> reload() => _load(null);

  Future<void> _load(Object? cursor) async {
    final run = ++_run;
    setState(() => _loading = true);
    try {
      final page = await widget.load(cursor);
      if (!mounted || run != _run) return;
      setState(() {
        if (cursor == null) _items.clear();
        _items.addAll(page.items);
        _next = page.items.isEmpty ? null : page.next;
        _error = null;
        _loaded = true;
        _loading = false;
      });
    } catch (e) {
      if (!mounted || run != _run) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final header = widget.header;
    if (_items.isEmpty) {
      final Widget body = _error != null
          ? MemoryNote(icon: Icons.cloud_off_rounded, title: tr('無法載入', 'Could not load'), text: memoryError(_error!), action: tr('重試', 'Try again'), onAction: reload)
          : !_loaded
          ? const Center(child: Padding(padding: EdgeInsets.all(32), child: CircularProgressIndicator()))
          : widget.empty;
      return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [?header, Expanded(child: body)]);
    }
    final lead = header == null ? 0 : 1;
    return RefreshIndicator(
      onRefresh: reload,
      child: ListView.builder(
        physics: const AlwaysScrollableScrollPhysics(),
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        padding: widget.padding,
        itemCount: _items.length + lead + (_next != null || _error != null ? 1 : 0),
        itemBuilder: (context, i) {
          if (i < lead) return header!;
          final index = i - lead;
          if (index < _items.length) {
            final entry = _items[index];
            return KeyedSubtree(key: ValueKey((entry.ref, entry.json['id'])), child: widget.itemBuilder?.call(entry) ?? MemoryTile(entry));
          }
          if (_error != null) {
            return ListTile(leading: const Icon(Icons.error_outline_rounded), title: Text(memoryError(_error!)), trailing: TextButton(onPressed: () => _load(_next), child: Text(tr('重試', 'Try again'))));
          }
          if (!_loading) WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted && !_loading) _load(_next); });
          return const Padding(padding: EdgeInsets.all(20), child: Center(child: SizedBox.square(dimension: 22, child: CircularProgressIndicator(strokeWidth: 2))));
        },
      ),
    );
  }
}

/// A chip that opens a list of choices.
class MemoryFilter<T> extends StatelessWidget {
  const MemoryFilter({super.key, required this.label, required this.value, required this.options, required this.onChanged, this.icon});
  final String label;
  final T? value;
  final Map<T, String> options;
  final ValueChanged<T?> onChanged;
  final IconData? icon;

  @override
  Widget build(BuildContext context) => MenuAnchor(
    style: MenuStyle(maximumSize: WidgetStatePropertyAll(Size(300, MediaQuery.sizeOf(context).height * .6))),
    menuChildren: [
      MenuItemButton(onPressed: () => onChanged(null), leadingIcon: Icon(value == null ? Icons.check_rounded : null), child: Text(tr('全部', 'All'))),
      for (final e in options.entries)
        MenuItemButton(
          onPressed: () => onChanged(e.key),
          leadingIcon: Icon(value == e.key ? Icons.check_rounded : null),
          child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 220), child: Text(e.value, maxLines: 1, overflow: TextOverflow.ellipsis)),
        ),
    ],
    builder: (context, menu, _) => FilterChip(
      avatar: icon == null || value != null ? null : Icon(icon, size: 16),
      label: Row(mainAxisSize: MainAxisSize.min, children: [
        ConstrainedBox(constraints: const BoxConstraints(maxWidth: 140), child: Text(value == null ? label : options[value] ?? '$value', maxLines: 1, overflow: TextOverflow.ellipsis)),
        const Icon(Icons.arrow_drop_down_rounded, size: 18),
      ]),
      labelPadding: const EdgeInsets.only(left: 6),
      showCheckmark: false,
      selected: value != null,
      onSelected: (_) => menu.isOpen ? menu.close() : menu.open(),
    ),
  );
}
