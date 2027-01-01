import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/session_controller.dart';
import '../../data/timeline.dart';
import '../../data/tool_display.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/error_text.dart';
import '../common/widgets.dart';
import 'agent_cards.dart';
import 'composer.dart';
import 'chat_header.dart';
import 'elicitation_sheet.dart';
import 'items.dart';
import 'execution_options.dart';
import 'plan_view.dart';
import 'subagent_panel.dart';
import 'working_indicator.dart';
import 'scroll_to_latest.dart';
import '../sessions/delete_chat.dart';
import '../../util/i18n.dart';
import '../memory/memory_sheets.dart';

const _chatContentWidth = 960.0;

class ChatPage extends StatefulWidget {
  const ChatPage({super.key, required this.sessionId, this.cwd, this.appBarBuilder, this.emptyBuilder});
  final String sessionId;
  final String? cwd;

  /// Replaces the chat's app bar (the companion screen has its own header).
  final PreferredSizeWidget Function(BuildContext context, SessionController controller)? appBarBuilder;

  /// Shown instead of "開始對話吧" while the chat is empty.
  final WidgetBuilder? emptyBuilder;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  SessionController? _c;
  SessionHub? _hub;
  StreamSubscription<String>? _toasts;
  final _scaffold = GlobalKey<ScaffoldState>();
  bool? _showSubagents;
  double _horizontalTravel = 0;

  void _backToChats() {
    final router = GoRouter.of(context);
    if (router.canPop()) {
      router.pop();
    } else {
      router.go('/');
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _bindSession();
  }

  @override
  void didUpdateWidget(ChatPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.sessionId != widget.sessionId) _bindSession();
  }

  void _bindSession() {
    final state = AppScope.read(context);
    if (_c?.sessionId == widget.sessionId && identical(_c?.client, state.client)) {
      return;
    }
    _toasts?.cancel();
    _showSubagents = null;
    if (_c case final previous?) _hub?.release(previous.sessionId);
    _c = null;
    final hub = _hub = state.hub;
    if (hub == null || widget.sessionId.isEmpty) return;
    final summary = state.sessions?.byId(widget.sessionId);
    final cwd = widget.cwd ?? summary?.cwd;
    _c = hub.open(widget.sessionId, cwd: cwd, projectless: summary?.projectless);
    _toasts = _c!.toasts.listen((msg) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(errorText(msg))));
      }
    });
    // Route and lifecycle own presence; a cached chat can attach off screen.
    state.liveActivity.follow(widget.sessionId);
  }

  @override
  void dispose() {
    _toasts?.cancel();
    // A chat replaced by an edited branch is forgotten once its page is gone.
    if (_c case final c?) _hub?.release(c.sessionId);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = _c;
    if (c == null) {
      return Scaffold(
        appBar: AppBar(
          automaticallyImplyLeading: false,
          leading: useWideLayout(context) ? null : BackButton(onPressed: _backToChats),
          title: const Text('聊天'),
        ),
        body: const Center(child: Text('找不到這個對話')),
      );
    }
    final state = AppScope.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([c, c.timeline, if (state.cpa != null) state.cpa!]),
      builder: (context, _) {
        final scheme = Theme.of(context).colorScheme;
        final quotaConfigured = state.cpa?.settings != null;
        final summary = state.sessions?.byId(c.sessionId);
        final title = c.timeline.title ?? summary?.title ?? c.displayLocation;
        final agentName = c.agent?.name ?? c.agentId;
        final owner = state.showBridgeOwner ? '${state.bridgeLabel(c.client.host)} · ' : '';
        return LayoutBuilder(
          builder: (context, constraints) {
            final wide = constraints.maxWidth >= 1000;
            final compact = constraints.maxWidth < 600 || !useWideLayout(context);
            // Subagent controls appear once the conversation has delegated work.
            final subagentCount = c.agentId == 'companion' ? 0 : c.timeline.subagents.length;
            final drawer = !wide && subagentCount > 0;
            final showSubagents = subagentCount > 0 && (_showSubagents ?? true);
            return Scaffold(
              key: _scaffold,
              endDrawerEnableOpenDragGesture: drawer,
              endDrawer: !drawer
                  ? null
                  : Drawer(
                      width: (constraints.maxWidth * .92).clamp(0.0, 380.0),
                      child: SubagentPanel(
                        key: ValueKey('drawer:${c.sessionId}'),
                        controller: c,
                        onClose: () => _scaffold.currentState?.closeEndDrawer(),
                      ),
                    ),
              appBar: widget.appBarBuilder?.call(context, c) ?? AppBar(
                toolbarHeight: MediaQuery.sizeOf(context).height < 500 ? 44 : 56,
                automaticallyImplyLeading: false,
                leading: useWideLayout(context) ? null : BackButton(onPressed: _backToChats),
                titleSpacing: useWideLayout(context) ? 20 : 0,
                title: ChatHeaderTitle(
                  title: title,
                  subtitle: '$owner$agentName · ${c.displayLocation}${c.desktopSync ? (c.desktopConnected ? ' · 桌面同步' : ' · 桌面未連線') : ''}',
                  agentId: c.agentId,
                  agentName: agentName,
                  model: c.modelFamily,
                  usage: state.cpa,
                  onUsageTap: () => context.push('/usage'),
                ),
                actions: [
                  if (subagentCount > 0 && (!quotaConfigured || constraints.maxWidth >= 430))
                    IconButton(
                      tooltip: '所有子代理',
                      isSelected: wide && showSubagents,
                      icon: Badge(
                        label: Text('$subagentCount'),
                        child: const Icon(Icons.account_tree_outlined),
                      ),
                      onPressed: () {
                        if (wide) {
                          setState(() => _showSubagents = !showSubagents);
                        } else {
                          _scaffold.currentState?.openEndDrawer();
                        }
                      },
                    ),
                  if (c.desktopSync && !c.desktopConnected)
                    IconButton(tooltip: '重新連接桌面', icon: const Icon(Icons.sync_rounded), onPressed: c.loading ? null : () => c.attach()),
                  if (!compact && c.client.supportsTerminal)
                    IconButton(
                      tooltip: '終端機',
                      icon: const Icon(Icons.terminal_rounded),
                      onPressed: c.cwd.isEmpty ? null : () => context.push('/terminal?cwd=${Uri.encodeQueryComponent(c.cwd)}'),
                    ),
                  if (!quotaConfigured || constraints.maxWidth >= 360) IconButton(
                    tooltip: '檔案',
                    icon: const Icon(Icons.folder_outlined),
                    onPressed: c.cwd.isEmpty ? null : () => context.push('/files?path=${Uri.encodeQueryComponent(c.cwd)}'),
                  ),
                  if (!compact && !c.projectless)
                    IconButton(
                      tooltip: 'Git 變更',
                      icon: const Icon(Icons.difference_outlined),
                      onPressed: c.cwd.isEmpty ? null : () => context.push('/git?cwd=${Uri.encodeQueryComponent(c.cwd)}'),
                    ),
                  PopupMenuButton<String>(
                    tooltip: '更多',
                    onSelected: (v) async {
                      switch (v) {
                        case 'view':
                          await showExecutionOptions(context, c);
                        case 'memory':
                          context.push('/memory');
                        case 'handoff':
                          await showMemoryHandoff(context, ref: 'conv:${c.sessionId}', title: title, cwd: c.projectless ? '' : c.cwd);
                        case 'usage':
                          context.push('/usage');
                        case 'subagents':
                          _scaffold.currentState?.openEndDrawer();
                        case 'files':
                          context.push('/files?path=${Uri.encodeQueryComponent(c.cwd)}');
                        case 'terminal':
                          context.push('/terminal?cwd=${Uri.encodeQueryComponent(c.cwd)}');
                        case 'git':
                          context.push('/git?cwd=${Uri.encodeQueryComponent(c.cwd)}');
                        case 'reimport':
                          await c.reimport();
                        case 'close':
                          if (await c.closeOnAgent() && context.mounted) {
                            ScaffoldMessenger.of(
                              context,
                            ).showSnackBar(SnackBar(content: Text(c.desktopSync ? '已停止桌面同步，桌面工作會繼續執行' : '已釋放電腦上的 agent 資源，再傳訊息會自動恢復')));
                          }
                        case 'copy':
                          await Clipboard.setData(ClipboardData(text: c.sessionId.substring(c.sessionId.indexOf(':') + 1)));
                        case 'delete':
                          if (await confirmDeleteChat(context, sessionId: c.sessionId, title: title, desktopSync: c.desktopSync) && context.mounted) context.go('/');
                      }
                    },
                    itemBuilder: (_) => [
                      const PopupMenuItem(value: 'view', child: Text('顯示與執行紀錄')),
                      if (c.client.supportsMemory) ...[
                        PopupMenuItem(value: 'memory', child: Text(tr('搜尋記憶與過去的對話', 'Search memories and past chats'))),
                        PopupMenuItem(value: 'handoff', enabled: c.client.isOnline && c.timeline.items.isNotEmpty, child: Text(tr('交給其他 Agent 接手', 'Hand over to another agent'))),
                      ],
                      const PopupMenuItem(value: 'usage', child: Text('CPA 用量')),
                      if (subagentCount > 0 && quotaConfigured && constraints.maxWidth < 430) const PopupMenuItem(value: 'subagents', child: Text('所有子代理')),
                      if (quotaConfigured && constraints.maxWidth < 360) PopupMenuItem(value: 'files', enabled: c.cwd.isNotEmpty, child: const Text('檔案')),
                      if (compact && c.client.supportsTerminal) PopupMenuItem(value: 'terminal', enabled: c.cwd.isNotEmpty, child: const Text('終端機')),
                      if (compact && !c.projectless) PopupMenuItem(value: 'git', enabled: c.cwd.isNotEmpty, child: const Text('Git 變更')),
                      const PopupMenuItem(value: 'reimport', child: Text('從電腦重新載入歷史')),
                      PopupMenuItem(value: 'close', child: Text(c.desktopSync ? '停止桌面同步' : '釋放 agent 資源')),
                      PopupMenuItem(value: 'copy', child: Text('複製 session id')),
                      PopupMenuItem(value: 'delete', enabled: c.client.isOnline && !c.loading && !c.running && c.blocking.isEmpty && c.timeline.queued == 0, child: const Text('刪除聊天')),
                    ],
                  ),
                ],
              ),
              body: Row(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Expanded(
                    child: Column(
                      children: [
                        ContentWidth(
                          maxWidth: _chatContentWidth,
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const ConnectionBanner(),
                              if (c.waitingForDesktop && c.client.isOnline)
                                Material(
                                  color: scheme.secondaryContainer,
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
                                    child: Row(children: [
                                      const Icon(Icons.sync_rounded, size: 16),
                                      const SizedBox(width: 8),
                                      Expanded(child: Text('等待桌面恢復連線。一直連不上時，請在 Codex 桌面開啟這個聊天。', style: TextStyle(color: scheme.onSecondaryContainer, fontSize: 12))),
                                    ]),
                                  ),
                                ),
                              if (c.error != null)
                                MaterialBanner(
                                  content: Text(errorText(c.error!)),
                                  actions: [TextButton(onPressed: c.attach, child: const Text('重試'))],
                                ),
                              if (c.agentId != 'companion' && c.timeline.planChecklist.isNotEmpty) PlanPanel(c.timeline.planChecklist),
                            ],
                          ),
                        ),
                        Expanded(
                          child: GestureDetector(
                            onHorizontalDragStart: !drawer ? null : (_) => _horizontalTravel = 0,
                            onHorizontalDragUpdate: !drawer ? null : (details) => _horizontalTravel += details.delta.dx,
                            onHorizontalDragEnd: !drawer
                                ? null
                                : (details) {
                                    if (_horizontalTravel < -72 || (details.primaryVelocity ?? 0) < -450) {
                                      _scaffold.currentState?.openEndDrawer();
                                    }
                                  },
                            child: _TimelineList(controller: c, emptyBuilder: widget.emptyBuilder),
                          ),
                        ),
                        if (c.pending.isNotEmpty)
                          ContentWidth(
                            maxWidth: _chatContentWidth,
                            child: ConstrainedBox(
                              constraints: BoxConstraints(maxHeight: constraints.maxHeight * .38),
                              child: SingleChildScrollView(child: _PendingBar(controller: c)),
                            ),
                          ),
                        ContentWidth(
                          maxWidth: _chatContentWidth,
                          child: SuggestedReplies(controller: c),
                        ),
                        ContentWidth(
                          maxWidth: _chatContentWidth,
                          child: Composer(controller: c),
                        ),
                      ],
                    ),
                  ),
                  if (wide && showSubagents) ...[
                    const VerticalDivider(width: 1),
                    SizedBox(
                      width: 350,
                      child: SubagentPanel(
                        key: ValueKey('sidebar:${c.sessionId}'),
                        controller: c,
                        onClose: () => setState(() => _showSubagents = false),
                      ),
                    ),
                  ],
                ],
              ),
            );
          },
        );
      },
    );
  }
}

class _TimelineList extends StatelessWidget {
  const _TimelineList({required this.controller, this.emptyBuilder});
  final SessionController controller;
  final WidgetBuilder? emptyBuilder;

  @override
  Widget build(BuildContext context) {
    final mode = AppScope.of(context).executionView(controller.agentId);
    final layout = chatTimelineLayout(controller, mode: mode);
    final items = layout.items;
    final running = controller.running;
    final older = controller.hasOlder;
    if (items.isEmpty && !running && !older) {
      final scheme = Theme.of(context).colorScheme;
      return Center(
        child: controller.loading
            ? const CircularProgressIndicator()
            : emptyBuilder?.call(context) ?? Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(Icons.chat_bubble_outline_rounded, size: 36, color: scheme.outline.withValues(alpha: .6)),
                  const SizedBox(height: 12),
                  Text('開始對話吧', style: TextStyle(color: scheme.outline)),
                ],
              ),
      );
    }
    // The request bar under the list already says what the turn waits for; the
    // indicator stays only when it also has a queue or thoughts to show.
    final asked =
        controller.timeline.state == 'requires_action' &&
        controller.blocking.isNotEmpty &&
        controller.timeline.queued == 0 &&
        !controller.thoughtSummary;
    final extra = running && !asked ? 1 : 0;
    // Newest at the bottom: a reversed list keeps the view pinned to the end while streaming.
    return ScrollToLatest(
      key: ValueKey(controller.sessionId),
      builder: (context, scrollController) => ContentScrollFrame(
        maxWidth: _chatContentWidth,
        padding: const EdgeInsets.only(top: 8, bottom: 8),
        builder: (context, padding) => ListView.builder(
        controller: scrollController,
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        reverse: true,
        padding: padding,
        itemCount: items.length + extra + (older ? 1 : 0),
        itemBuilder: (context, index) {
          if (extra == 1 && index == 0) {
            if (controller.agentId == 'companion') {
              return CompanionWorkingStatus(timeline: controller.timeline);
            }
            return WorkingIndicator(
              key: ValueKey('working:${controller.sessionId}'),
              timeline: controller.timeline,
              showThoughts: controller.thoughtSummary,
              waitingForInput: controller.blocking.any((req) => !req.isPermission),
            );
          }
          if (index == items.length + extra) {
            return _OlderHistory(key: ValueKey('older:${controller.sessionId}'), controller: controller);
          }
          final i = items.length - 1 - (index - extra);
          final item = items[i];
          return TimelineItemView(
            key: ValueKey(item.key),
            item: item,
            mode: mode,
            files: layout.files[item] ?? const [],
            controller: controller,
            isLast: i == items.length - 1 || (i == items.length - 2 && items.last is! MessageItem),
          );
        },
        ),
      ),
    );
  }
}

/// The top of a paged history. The list builds it only near the viewport, so
/// building it fetches the previous page; a failed page waits for a tap.
class _OlderHistory extends StatelessWidget {
  const _OlderHistory({super.key, required this.controller});
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    final c = controller;
    final ready = c.client.isOnline && c.attached;
    if (ready && !c.loadingOlder && c.olderError == null) {
      WidgetsBinding.instance.addPostFrameCallback((_) => c.loadOlder());
    }
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: Center(
        child: c.loadingOlder
            ? const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2))
            : TextButton.icon(
                onPressed: ready ? c.loadOlder : null,
                icon: const Icon(Icons.history_rounded, size: 18),
                label: Text(c.olderError ?? (ready ? '載入較早的訊息' : '連上電腦後可載入較早的訊息')),
              ),
      ),
    );
  }
}

/// Sticky bar above the composer for the oldest open request.
class _PendingBar extends StatelessWidget {
  const _PendingBar({required this.controller});
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    // What holds up the agent comes before questions it does not wait for.
    final req = controller.blocking.firstOrNull ?? controller.pending.values.first;
    final scheme = Theme.of(context).colorScheme;
    final toolKind = req.toolCall['kind'] as String?;
    final companion = controller.agentId == 'companion';
    final accent = req.isPermission ? scheme.warning : scheme.tertiary;
    final detail = req.isPermission ? (companion ? companionPermissionSummary(req.toolCall) : null) ?? _detail(req) : null;
    final title = !req.isPermission ? req.title : companion
        ? '需要批准：${companionPermissionTitle(req.toolCall)}'
        : '需要批准：${toolTitle(title: req.title, name: req.toolCall['name'] as String?, kind: toolKind, rawInput: req.toolCall['rawInput'], metadata: req.toolCall['_meta'])}';
    return Material(
      color: Color.alphaBlend(accent.withValues(alpha: .08), scheme.surfaceContainerLow),
      shape: Border(top: BorderSide(color: accent.withValues(alpha: .4))),
      child: SafeArea(
        top: false,
        bottom: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 1),
                    child: Icon(
                      req.isPermission ? toolIcon(toolKind) : Icons.help_outline_rounded,
                      size: 18,
                      color: accent,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      title,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontWeight: FontWeight.w600, fontSize: 14, height: 1.35, color: scheme.onSurface),
                    ),
                  ),
                  if (controller.pending.length > 1)
                    Padding(
                      padding: const EdgeInsets.only(left: 8, top: 1),
                      child: Text('還有 ${controller.pending.length - 1} 個', style: TextStyle(fontSize: 12, color: scheme.outline)),
                    ),
                ],
              ),
              if (req.isBackground)
                Padding(
                  padding: const EdgeInsets.only(left: 28, top: 2),
                  child: Text('Agent 正繼續工作，可以稍後回答', style: TextStyle(fontSize: 12, color: scheme.onSurfaceVariant)),
                ),
              if (req.isPermission) PermissionPreview(request: req, controller: controller, detail: detail),
              const SizedBox(height: 12),
              if (req.isPermission)
                PermissionButtons(req: req, controller: controller)
              else
                FilledButton.icon(
                  icon: const Icon(Icons.edit_note_rounded),
                  label: const Text('回答'),
                  onPressed: () => showElicitationSheet(context, controller, req),
                ),
            ],
          ),
        ),
      ),
    );
  }

  String? _detail(PendingRequest req) {
    final input = req.toolCall['rawInput'];
    final mcp = mcpToolOf(title: req.toolCall['title'] as String?, name: req.toolCall['name'] as String?, rawInput: input, metadata: req.toolCall['_meta']);
    if (mcp != null) return argumentSummary(mcp.arguments);
    if (input is Map) {
      if (input['command'] != null) {
        return '\$ ${input['command'] is List ? (input['command'] as List).join(' ') : input['command']}';
      }
      if (input['file_path'] != null) return '${input['file_path']}';
      if (input['path'] != null) return '${input['path']}';
    }
    final tool = controller.timeline.items.whereType<ToolItem>().where((t) => t.toolCallId == req.toolCall['toolCallId']).firstOrNull;
    final ti = tool?.rawInput;
    if (ti is Map && ti['command'] != null) return '\$ ${ti['command']}';
    return null;
  }
}
