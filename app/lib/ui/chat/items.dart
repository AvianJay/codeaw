import 'dart:async';
import 'dart:convert';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/models.dart';
import '../../data/execution_view.dart';
import 'execution_options.dart';
import '../../data/session_controller.dart';
import '../../data/subagent.dart';
import '../../data/timeline.dart';
import '../../data/tool_display.dart';
import '../../util/diff.dart';
import '../common/app_theme.dart';
import '../common/code_view.dart';
import '../common/diff_view.dart';
import '../common/error_text.dart';
import '../common/link_text.dart';
import '../common/markdown.dart';
import '../common/markdown_blocks.dart';
import '../common/image_preview.dart';
import '../common/markdown_image.dart';
import 'agent_cards.dart';
import 'codex_permissions.dart';
import 'elicitation_sheet.dart';
import 'plan_view.dart';
import 'subagent_card.dart';
import 'turn_summary.dart';
import 'workflow_view.dart';
import '../memory/memory_sheets.dart';

typedef ChatTimelineLayout = ({List<TimelineItem> items, Map<MessageItem, List<CardItem>> files});

/// Place scoped file cards without rewriting the persisted timeline. Codex/GPT
/// thoughts are shown by their turn summary, except in histories without one.
ChatTimelineLayout chatTimelineLayout(SessionController controller, {ExecutionView? mode}) {
  mode ??= ExecutionView.detailed;
  final companion = controller.agentId == 'companion';
  final timeline = controller.timeline;
  final roots = timeline.rootItems;
  final hidden = <TimelineItem>{};
  if (controller.thoughtSummary) {
    for (final turn in [...roots.whereType<TurnSummaryItem>(), ?timeline.currentTurn]) {
      hidden.addAll(turn.messages.where((m) => m.role == MessageRole.thought));
    }
  }
  final byTurn = <String, Map<String, CardItem>>{};
  for (final card in roots.whereType<CardItem>()) {
    if (!card.inline) hidden.add(card);
    if (card.kind == 'files' && card.card['turnPromptId'] is String) {
      (byTurn[card.card['turnPromptId']] ??= {})[card.cardId] = card;
    }
  }
  final files = <MessageItem, List<CardItem>>{};
  if (byTurn.isNotEmpty) {
    final messages = <String, List<MessageItem>>{};
    for (final m in roots.whereType<MessageItem>()) {
      if (m.role == MessageRole.agent && m.parentToolCallId == null && byTurn.containsKey(m.replyTurnId)) {
        (messages[m.replyTurnId!] ??= []).add(m);
      }
    }
    for (final entry in messages.entries) {
      final cards = byTurn[entry.key]!;
      hidden.addAll(cards.values);
      // The last reply hosts any unclaimed cards, including during streaming.
      // Earlier messages in this turn keep only the groups they explicitly used.
      for (final m in entry.value.take(entry.value.length - 1)) {
        if (cards.isEmpty || !m.text.contains('<codeaw-files')) continue;
        for (final marker in _fileMarkers(m.text, cards.keys.toSet())) {
          final card = cards.remove(marker.id);
          if (card != null) (files[m] ??= []).add(card);
        }
      }
      if (cards.isNotEmpty) files[entry.value.last] = cards.values.toList();
    }
  }
  final minimal = companion || mode == ExecutionView.minimal;
  if (minimal) {
    hidden.addAll(roots.whereType<MessageItem>().where((m) => m.role == MessageRole.thought));
    hidden.addAll(roots.whereType<TurnSummaryItem>());
  }
  final visible = roots.where((i) => !hidden.contains(i) && !(i is MessageItem && i.removed)).toList();
  if (companion) {
    return (
      items: [
        for (final item in visible)
          if (item is ToolItem) ..._companionAttachments(item)
          else if (item is! PermissionItem || !controller.pending.containsKey(item.requestId)) item,
      ],
      files: files,
    );
  }
  if (mode == ExecutionView.detailed) return (items: visible, files: files);
  final folded = <TimelineItem>[];
  for (var i = 0; i < visible.length;) {
    final start = i;
    while (i < visible.length && visible[i] is ToolItem) {
      final tool = visible[i] as ToolItem;
      if (!routineRead(tool) || timeline.isSubagent(tool)) break;
      i++;
    }
    if (minimal && i > start) continue;
    if (i - start > 1) {
      folded.add(_ReadGroup(visible.sublist(start, i).cast<ToolItem>()));
    } else {
      folded.add(visible[start]);
      i = start + 1;
    }
  }
  return (items: folded, files: files);
}

Iterable<_CompanionAttachment> _companionAttachments(ToolItem tool) sync* {
  for (final (index, part) in (tool.content ?? const <Map<String, dynamic>>[]).indexed) {
    if (part case {'type': 'content', 'content': final Map<String, dynamic> block} when block['type'] == 'image') {
      yield _CompanionAttachment('attachment:${tool.key}:$index', block);
    }
  }
}

class _CompanionAttachment extends TimelineItem {
  _CompanionAttachment(super.key, this.block);
  final Map<String, dynamic> block;
}

/// Do not collapse ambiguous actions, failed commands, diffs, or policy warnings.
bool routineRead(ToolItem t) {
  if (t.status != 'completed' || t.deferredDiff || (t.exitCode ?? 0) != 0 || t.checklist != null ||
      t.content?.any((p) => p['type'] == 'diff') == true || toolReportsPolicyBlock(t) ||
      (t.rawOutput is Map && (t.rawOutput as Map)['isError'] == true)) {
    return false;
  }
  if (t.effects case final effects?) {
    return effects.isNotEmpty && effects.every((e) => e == 'read');
  }
  return t.mcp == null && (const {'read', 'search'}.contains(t.kind) || t.title == 'Check the time');
}

class _ReadGroup extends TimelineItem {
  _ReadGroup(this.tools) : super('reads:${tools.first.key}');
  final List<ToolItem> tools;
}

Iterable<({int line, String id})> _fileMarkers(String text, Set<String> ids) sync* {
  for (final section in splitMarkdownBlocks(text, fileIds: ids)) {
    if (section.node?.type == 'codeaw-files') yield (line: section.line, id: section.node!.body);
  }
}

/// Builds the widget for one timeline item; rebuilt only when that item changes.
class TimelineItemView extends StatelessWidget {
  const TimelineItemView({super.key, required this.item, required this.controller, required this.isLast, this.files = const [], this.depth = 0, this.expandSubagent = false, this.mode = ExecutionView.detailed});
  final ExecutionView mode;

  final TimelineItem item;
  final List<CardItem> files;
  final SessionController controller;
  final bool isLast;
  final int depth;
  final bool expandSubagent;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: item,
      builder: (context, _) => switch (item) {
        MessageItem m => m.role == MessageRole.user
            ? switch (m.taskNotification) {
                final notice? => TaskNotificationView(notice),
                null => UserMessageView(m, controller: controller),
              }
            : m.role == MessageRole.thought
                ? ThoughtView(m, markdown: controller.thoughtSummary)
                : AgentMessageView(m, streaming: isLast && controller.running, controller: controller, files: files),
        _CompanionAttachment a => Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
          child: Align(alignment: Alignment.centerLeft, child: BlockImage(a.block)),
        ),
        _ReadGroup g => ExpansionTile(
          key: PageStorageKey(g.key),
          dense: true,
          leading: const Icon(Icons.manage_search_rounded, size: 19),
          title: Text('已查閱 ${g.tools.length} 項', style: Theme.of(context).textTheme.bodySmall),
          children: [for (final tool in g.tools) TimelineItemView(key: ValueKey(tool.key), item: tool, controller: controller, isLast: false)],
        ),
        ToolItem t => controller.timeline.isSubagent(t)
            ? SubagentCard(
                tool: t,
                timeline: controller.timeline,
                nested: depth > 0,
                initiallyExpanded: expandSubagent,
                report: t.workflow != null
                    ? WorkflowDetails(t, controller: controller)
                    : t.detailsDeferred
                    // Workflow agents' results are not kept inline in lazy histories.
                    ? _DeferredDetails(t, controller: controller)
                    : _ToolDetails(t, showInput: false, showEmpty: false, excludeText: t.subagent?.task),
                itemBuilder: (child) => TimelineItemView(key: ValueKey(child.key), item: child, controller: controller, isLast: false, depth: depth + 1),
              )
            : t.checklist != null
                ? StepsToolCard(
                    t,
                    checklist: t.checklist!,
                    extraDetails: t.status == 'failed' && !t.detailsDeferred ? _ToolDetails(t, showInput: false, showEmpty: false) : null,
                    footer: toolReportsPolicyBlock(t) ? CodexPolicyHint(controller) : null,
                  )
                : ToolCallCard(t, controller: controller),
        PermissionItem p => PermissionCard(p, controller: controller),
        ElicitationItem e => ElicitationCard(e, controller: controller),
        NoticeItem n => _Note(icon: Icons.info_outline_rounded, text: n.description == null ? n.title : '${n.title}\n${n.description}'),
        ErrorItem e => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            _Note(icon: Icons.error_outline_rounded, text: errorText(e.message), error: true),
            if (reportsPolicyBlock(e.message)) CodexPolicyHint(controller),
          ]),
        StopItem s => _Note(icon: Icons.stop_circle_outlined, text: stopReasonLabel(s.stopReason)),
        CardItem c => AgentCardView(c, controller: controller),
        TurnSummaryItem t => TurnSummaryView(
            turn: t,
            compact: mode != ExecutionView.detailed,
            showThoughts: controller.thoughtSummary,
            onReusePrompt: controller.running || t.prompt?.promptText.isNotEmpty != true ? null : () => controller.reusePrompt(t.prompt!),
          ),
        _ => const SizedBox.shrink(),
      },
    );
  }
}

String stopReasonLabel(String reason) => switch (reason) {
      'cancelled' => '已停止',
      'max_tokens' => '達到輸出長度上限',
      'max_turn_requests' => '達到單回合請求上限',
      'refusal' => 'Agent 拒絕繼續',
      'error' => '回合因錯誤結束',
      _ => '回合結束：$reason',
    };

class _Note extends StatelessWidget {
  const _Note({required this.icon, required this.text, this.error = false});
  final IconData icon;
  final String text;
  final bool error;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final color = error ? scheme.error : scheme.outline;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Icon(icon, size: 16, color: color),
        const SizedBox(width: 8),
        Expanded(child: SelectableText(text, style: TextStyle(fontSize: 12.5, color: color))),
      ]),
    );
  }
}

class UserMessageView extends StatelessWidget {
  const UserMessageView(this.m, {super.key, this.controller});
  final MessageItem m;
  final SessionController? controller;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    if (m.removed) return const SizedBox.shrink();
    if (m.wakeup case final wakeup?) {
      // The companion woke itself up; the user did not type this.
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
        child: Center(
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(color: scheme.surfaceContainerHigh, borderRadius: BorderRadius.circular(CodeawRadii.lg)),
            child: Text(
              '⏰ ${wakeup['label'] ?? '排程'}${m.queued && m.dequeued == null ? ' · 排隊中' : ''}',
              style: TextStyle(fontSize: 12, color: scheme.onSurfaceVariant),
            ),
          ),
        ),
      );
    }
    final badges = <String>[
      if (m.sourceSessionId != null) '來自 ${m.sourceSessionId!.split(':').first} 對話',
      if (m.autoContinue) '額度恢復後自動接續',
      if (m.steered) '插入回合中',
      if (m.queued && m.dequeued == null)
        switch (m.held) { null => '排隊中', 'restart' => '電腦端重新啟動，已暫停', _ => '上一回合未完成，已暫停' },
      if (m.dequeued == 'cancelled') '已取消',
    ];
    return Padding(
      padding: const EdgeInsets.fromLTRB(48, 12, 16, 4),
      child: Align(
        alignment: Alignment.centerRight,
        child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            decoration: BoxDecoration(
              color: m.dequeued == 'cancelled' ? scheme.surfaceContainerHighest : scheme.userBubble,
              borderRadius: const BorderRadius.only(
                topLeft: Radius.circular(CodeawRadii.xl - 4),
                topRight: Radius.circular(CodeawRadii.xl - 4),
                bottomLeft: Radius.circular(CodeawRadii.xl - 4),
                bottomRight: Radius.circular(CodeawRadii.xs),
              ),
            ),
            child: m.answer == null ? _UserParts(m.parts, text: m.text, controller: controller) : _QuestionAnswer(m),
          ),
          if (badges.isNotEmpty || m.receipt != null || (controller?.client.supportsPromptEditing ?? false))
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: Wrap(spacing: 5, crossAxisAlignment: WrapCrossAlignment.center, children: [
                if (badges.isNotEmpty) Text(badges.join(' · '), style: TextStyle(fontSize: 11, color: scheme.outline)),
                if (m.receipt != null) _MessageReceipt(m.receipt!),
                if (controller != null)
                  ListenableBuilder(
                    listenable: controller!,
                    builder: (context, _) {
                      final c = controller!;
                      if (!c.canEdit(m)) return const SizedBox.shrink();
                      final checking = c.checkingEdit == m.mid;
                      return IconButton(
                        tooltip: '編輯並從這裡重新開始',
                        // A small mark with a 44 px target.
                        visualDensity: const VisualDensity(horizontal: -1, vertical: -1),
                        constraints: const BoxConstraints(minWidth: 36, minHeight: 36),
                        iconSize: 16,
                        onPressed: c.checkingEdit == null && !c.submittingEdit ? () => c.startEdit(m) : null,
                        icon: checking
                            ? const SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 2))
                            : Icon(Icons.edit_outlined, color: scheme.outline),
                      );
                    },
                  ),
                if (controller != null && m.held != null && m.queued && m.dequeued == null)
                  ListenableBuilder(
                    listenable: controller!,
                    builder: (context, _) => TextButton.icon(
                      onPressed: controller!.client.isOnline && !controller!.removingPrompt(m.promptId!)
                          ? () => controller!.releasePrompt(m) : null,
                      style: TextButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 8), minimumSize: const Size(0, 44)),
                      icon: const Icon(Icons.send_rounded, size: 16),
                      label: const Text('立即送出', style: TextStyle(fontSize: 12)),
                    ),
                  ),
                if (controller != null && m.canRemovePending)
                  ListenableBuilder(
                    listenable: controller!,
                    builder: (context, _) => TextButton.icon(
                      onPressed: controller!.client.isOnline && !controller!.removingPrompt(m.promptId!)
                          ? () => controller!.removePrompt(m) : null,
                      style: TextButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 8), minimumSize: const Size(0, 44)),
                      icon: const Icon(Icons.close_rounded, size: 16),
                      label: const Text('取消待送訊息', style: TextStyle(fontSize: 12)),
                    ),
                  ),
              ]),
            ),
        ]),
      ),
    );
  }
}

class _MessageReceipt extends StatelessWidget {
  const _MessageReceipt(this.status);
  final String status;
  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final (icon, label, color) = switch (status) {
      'read' => (Icons.done_all_rounded, 'AI 已開始處理', scheme.primary),
      'received' => (Icons.check_rounded, '伺服器已收到', scheme.outline),
      'failed' => (Icons.error_outline_rounded, '處理失敗，請查看錯誤', scheme.error),
      'unknown' => (Icons.schedule_rounded, '送達結果未知，請確認聊天紀錄後再重試', scheme.outline),
      _ => (Icons.schedule_rounded, '傳送中', scheme.outline),
    };
    return Tooltip(message: label, child: Icon(icon, size: 15, color: color, semanticLabel: label));
  }
}

/// Text and file mentions flow as one paragraph; images and other blocks stand alone.
class _UserParts extends StatefulWidget {
  const _UserParts(this.parts, {required this.text, this.controller});
  final List<Map<String, dynamic>> parts;
  final String text;
  final SessionController? controller;

  @override
  State<_UserParts> createState() => _UserPartsState();
}

class _UserPartsState extends State<_UserParts> {
  final _taps = <TapGestureRecognizer>[];

  void _releaseTaps() {
    for (final tap in _taps) {
      tap.dispose();
    }
    _taps.clear();
  }

  @override
  void dispose() {
    _releaseTaps();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final parts = widget.parts;
    final children = <Widget>[];
    var spans = <InlineSpan>[];
    _releaseTaps();
    void paragraph() {
      if (spans.isEmpty) return;
      children.add(Text.rich(TextSpan(children: spans), style: TextStyle(color: scheme.onPrimaryContainer, fontSize: 15, height: 1.45)));
      spans = [];
    }

    for (final part in parts) {
      switch (part['type']) {
        case 'text':
          // A prompt stays as typed, but a web link in it — pasted, or written as [label](url) — opens.
          for (final run in linkRuns(part['text'] as String? ?? '')) {
            final url = run.url;
            if (url == null) {
              spans.add(TextSpan(text: run.text));
              continue;
            }
            final tap = TapGestureRecognizer()..onTap = () => openLink(context, url);
            _taps.add(tap);
            spans.add(TextSpan(
              text: run.text,
              recognizer: tap,
              mouseCursor: SystemMouseCursors.click,
              semanticsLabel: run.text == url ? null : '${run.text}，連結',
              style: TextStyle(
                color: scheme.primary,
                fontWeight: FontWeight.w600,
                decoration: TextDecoration.underline,
                decorationColor: scheme.primary,
              ),
            ));
          }
        case 'resource_link':
          spans.add(WidgetSpan(alignment: PlaceholderAlignment.middle, child: MentionChip(part)));
        case 'image':
          paragraph();
          children.add(Padding(padding: const EdgeInsets.symmetric(vertical: 4), child: BlockImage(part, maxHeight: 220)));
        default:
          paragraph();
          children.add(Padding(padding: const EdgeInsets.symmetric(vertical: 2), child: MentionChip(part)));
      }
    }
    paragraph();
    return MemorySelectionArea(text: widget.text, controller: widget.controller, child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: children));
  }
}

/// A file or folder named in a prompt (`resource_link`, or embedded `resource`); opens on the bridge.
class MentionChip extends StatelessWidget {
  const MentionChip(this.block, {super.key});
  final Map<String, dynamic> block;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final resource = block['resource'] is Map ? block['resource'] as Map : block;
    final uri = resource['uri'] as String? ?? '';
    final name = block['name'] as String? ?? '';
    final directory = name.endsWith('/');
    final label = name.isNotEmpty ? folderName(name) : (uri.isNotEmpty ? folderName(Uri.decodeFull(uri)) : '${block['type']}');
    String? path;
    try {
      path = uri.isEmpty ? null : markdownImagePath(uri);
    } on FormatException {
      path = null;
    } on ArgumentError {
      path = null;
    } on UnsupportedError {
      path = null;
    }
    final target = path;
    return Tooltip(
      message: name.isNotEmpty ? name : uri,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 1, vertical: 1),
        child: Material(
          color: scheme.onPrimaryContainer.withValues(alpha: 0.1),
          borderRadius: BorderRadius.circular(6),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: target == null
                ? null
                : () => context.push(Uri(path: directory ? '/files' : '/file', queryParameters: {'path': target}).toString()),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(directory ? Icons.folder_outlined : Icons.description_outlined, size: 14, color: scheme.onPrimaryContainer),
                const SizedBox(width: 4),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 220),
                  child: Text(
                    directory ? '$label/' : label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: scheme.onPrimaryContainer, height: 1.2),
                  ),
                ),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

/// An ACP image block: inline base64 or a `codeaw-blob:` reference served by the bridge.
class BlockImage extends StatelessWidget {
  const BlockImage(this.block, {super.key, this.maxHeight = 240});
  final Map<String, dynamic> block;
  final double maxHeight;

  @override
  Widget build(BuildContext context) {
    final data = block['data'] as String? ?? '';
    final uri = block['uri'] as String? ?? '';
    final provider = markdownImageProvider(
      data.isNotEmpty ? 'data:${block['mimeType'] ?? 'image/png'};base64,$data' : uri,
      client: uri.startsWith('codeaw-blob:') ? AppScope.of(context).client : null,
    );
    if (provider == null) return const Icon(Icons.broken_image_outlined);
    return DeferredImage(
      provider: provider,
      builder: (context) => ClipRRect(
        borderRadius: BorderRadius.circular(CodeawRadii.md),
        child: InkWell(
          onTap: () => showImagePreview(context, provider),
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: maxHeight),
            child: Image(image: provider, fit: BoxFit.contain, semanticLabel: '圖片，點擊放大',
              errorBuilder: (_, _, _) => const Icon(Icons.broken_image_outlined)),
          ),
        ),
      ),
    );
  }
}

class AgentMessageView extends StatelessWidget {
  const AgentMessageView(this.m, {super.key, required this.streaming, this.controller, this.files = const []});
  final MessageItem m;
  final bool streaming;
  final SessionController? controller;
  final List<CardItem> files;

  @override
  Widget build(BuildContext context) {
    final text = m.text;
    final activeController = controller;
    Widget markdown(String value) => MemorySelectionArea(
      text: text,
      controller: activeController,
      child: Markdown(
        value,
        streaming: streaming,
        client: activeController?.client,
        basePath: activeController?.cwd,
        style: Theme.of(context).textTheme.bodyLarge?.copyWith(fontSize: 15, height: 1.55),
      ),
    );
    Widget group(CardItem card) => AgentCardView(card, key: ValueKey(card.cardId), controller: activeController!);
    final remaining = activeController == null ? <String, CardItem>{} : {for (final card in files) card.cardId: card};
    final body = <Widget>[];
    if (remaining.isNotEmpty && text.contains('<codeaw-files')) {
      final lines = text.split('\n');
      var start = 0;
      void addText(int end) {
        final value = lines.sublist(start, end).join('\n');
        if (value.trim().isNotEmpty) body.add(markdown(value));
      }
      for (final marker in _fileMarkers(text, remaining.keys.toSet())) {
        addText(marker.line);
        final card = remaining.remove(marker.id);
        if (card != null) body.add(group(card));
        start = marker.line + 1;
      }
      addText(lines.length);
    } else if (text.isNotEmpty) {
      body.add(markdown(text));
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
      child: GestureDetector(
        onLongPress: () {
          if (activeController != null) {
            unawaited(showMessageMenu(context, activeController, text));
            return;
          }
          Clipboard.setData(ClipboardData(text: text));
          ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已複製訊息'), duration: Duration(seconds: 1)));
        },
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          ...body,
          for (final p in m.parts.where((p) => p['type'] == 'image')) Padding(padding: const EdgeInsets.only(top: 6), child: BlockImage(p)),
          ...remaining.values.map(group),
        ]),
      ),
    );
  }
}

class ThoughtView extends StatefulWidget {
  const ThoughtView(this.m, {super.key, this.markdown = false});
  final MessageItem m;

  /// Codex/GPT summaries: the collapsed line drops `**` markers, the expanded text renders Markdown.
  final bool markdown;

  @override
  State<ThoughtView> createState() => _ThoughtViewState();
}

class _ThoughtViewState extends State<ThoughtView> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final text = widget.m.text.trim();
    if (text.isEmpty) return const SizedBox.shrink();
    final firstLine = text.split('\n').first;
    final style = TextStyle(fontSize: 12.5, fontStyle: FontStyle.italic, color: scheme.outline, height: 1.35);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 2),
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: () => setState(() => _open = !_open),
        child: Padding(
          padding: const EdgeInsets.all(6),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Icon(Icons.psychology_alt_outlined, size: 16, color: scheme.outline),
            const SizedBox(width: 6),
            Expanded(
              child: widget.markdown && _open
                  ? Markdown(text, style: style)
                  : Text(
                      _open ? text : widget.markdown ? firstLine.replaceAll('**', '').trim() : firstLine,
                      maxLines: _open ? null : 1,
                      overflow: _open ? null : TextOverflow.ellipsis,
                      style: style,
                    ),
            ),
          ]),
        ),
      ),
    );
  }
}

IconData toolIcon(String? kind) => switch (kind) {
      'read' => Icons.description_outlined,
      'edit' => Icons.edit_note_rounded,
      'delete' => Icons.delete_outline_rounded,
      'move' => Icons.drive_file_move_outline,
      'search' => Icons.search_rounded,
      'execute' => Icons.terminal_rounded,
      'think' => Icons.account_tree_outlined,
      'fetch' => Icons.public_rounded,
      'switch_mode' => Icons.swap_horiz_rounded,
      _ => Icons.build_outlined,
    };

class ToolCallCard extends StatefulWidget {
  const ToolCallCard(this.t, {super.key, required this.controller});
  final ToolItem t;
  final SessionController controller;

  @override
  State<ToolCallCard> createState() => _ToolCallCardState();
}

class _ToolCallCardState extends State<ToolCallCard> {
  bool? _open;

  @override
  Widget build(BuildContext context) {
    final t = widget.t;
    final scheme = Theme.of(context).colorScheme;
    final hasDiff = t.deferredDiff || (t.content ?? const []).any((c) => c['type'] == 'diff');
    final open = _open ?? (!t.detailsDeferred && hasDiff && t.kind == 'edit' && t.status != 'failed');
    if (open && t.detailsDeferred && !t.loadingDetails && t.detailError == null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) widget.controller.loadToolDetails(t);
      });
    }
    final status = t.status ?? 'pending';
    final Widget statusIcon = switch (status) {
      'completed' => Icon(Icons.check_circle_rounded, size: 16, color: scheme.success),
      'failed' => Icon(Icons.cancel_rounded, size: 16, color: scheme.error),
      _ => const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 1.8)),
    };
    final exit = t.exitCode;
    final mcp = t.mcp;
    final arguments = toolArguments(mcp, t.rawInput, t.kind);
    final command = mcp == null && (t.kind == 'execute' || arguments['command'] != null);
    final inputTitle = argumentTitle(arguments) ?? (command ? commandPurpose(arguments) : null);
    final sourceTitle = toolTitle(title: t.title, name: t.name, metadata: t.meta);
    final summary = open || !t.bareTitle ? null : argumentSummary({
      for (final entry in arguments.entries)
        if (inputTitle == null || entry.key != 'title') entry.key: entry.value,
    });
    return Padding(
      // Runs of calls read as one quiet stack: a fill, no outline per row.
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 2),
      child: Material(
        color: open ? scheme.surfaceContainer : scheme.surfaceContainerLow,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(CodeawRadii.md)),
        clipBehavior: Clip.antiAlias,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          InkWell(
            onTap: () => setState(() => _open = !open),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 9, 10, 9),
              child: Row(children: [
                Icon(mcp != null ? Icons.extension_outlined : toolIcon(t.kind), size: 17, color: scheme.onSurfaceVariant),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    if (inputTitle != null)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 3),
                        child: Text(
                          inputTitle,
                          maxLines: open ? 4 : 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500),
                        ),
                      ),
                    Text.rich(
                      TextSpan(children: [
                        if (mcp != null) WidgetSpan(alignment: PlaceholderAlignment.middle, child: _McpServerTag(mcp)),
                        TextSpan(text: mcp?.tool ?? sourceTitle),
                      ]),
                      maxLines: open ? 4 : 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: inputTitle == null ? (command ? 12.5 : 13.5) : 12,
                        fontWeight: inputTitle == null && !command ? FontWeight.w500 : FontWeight.normal,
                        color: inputTitle == null ? null : scheme.onSurfaceVariant,
                        // A command is read character by character; prose is not.
                        fontFamily: command ? 'monospace' : null,
                        fontFamilyFallback: command ? const ['Roboto Mono', 'Noto Sans Mono'] : null,
                      ),
                    ),
                    if (summary != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(summary, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: scheme.onSurfaceVariant)),
                      ),
                  ]),
                ),
                if (exit != null && exit != 0)
                  Padding(padding: const EdgeInsets.only(right: 6), child: Text('exit $exit', style: TextStyle(fontSize: 11, color: scheme.error))),
                const SizedBox(width: 6),
                statusIcon,
                const SizedBox(width: 4),
                Icon(open ? Icons.expand_less_rounded : Icons.expand_more_rounded, size: 18, color: scheme.outline),
              ]),
            ),
          ),
          if (open && t.detailsDeferred) _DeferredDetails(t, controller: widget.controller),
          if (open && !t.detailsDeferred) _ToolDetails(t),
          if (toolReportsPolicyBlock(t)) CodexPolicyHint(widget.controller),
        ]),
      ),
    );
  }
}

/// Replayed tool output above the lazy-history threshold, read on demand.
class _DeferredDetails extends StatelessWidget {
  const _DeferredDetails(this.t, {required this.controller});
  final ToolItem t;
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
      child: t.loadingDetails
          ? const LinearProgressIndicator()
          : TextButton.icon(
              onPressed: () => controller.loadToolDetails(t),
              icon: const Icon(Icons.download_rounded, size: 16),
              label: Text(t.detailError ?? '讀取完整輸出'),
            ),
    );
  }
}

/// The MCP server in front of its tool name.
class _McpServerTag extends StatelessWidget {
  const _McpServerTag(this.mcp);
  final McpToolRef mcp;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Tooltip(
      message: 'MCP 伺服器：${mcp.server}',
      child: Container(
        constraints: const BoxConstraints(maxWidth: 160),
        margin: const EdgeInsets.only(right: 6),
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
        decoration: BoxDecoration(color: scheme.secondaryContainer, borderRadius: BorderRadius.circular(6)),
        child: Text(
          mcp.serverLabel,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: scheme.onSecondaryContainer),
        ),
      ),
    );
  }
}

class _ToolDetails extends StatelessWidget {
  const _ToolDetails(this.t, {this.showInput = true, this.showEmpty = true, this.excludeText});
  final ToolItem t;
  final bool showInput;
  final bool showEmpty;
  final String? excludeText;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final children = <Widget>[];
    final input = t.rawInput;
    final arguments = showInput && t.bareTitle ? toolArguments(t.mcp, input, t.kind) : const {};
    if (arguments.isNotEmpty) {
      children.add(CodeBlock(code: const JsonEncoder.withIndent('  ').convert(arguments), language: 'json', maxHeight: 200));
    }
    final inputOnly = children.length;
    if (showInput && input is Map && input['command'] != null) {
      final cmd = shellCommand(input['command'] is List ? (input['command'] as List).join(' ') : '${input['command']}');
      children.add(CodeBlock(code: '\$ $cmd', language: 'bash', wrap: true));
    }
    if (t.terminalOutput.isNotEmpty) {
      final out = t.terminalOutput.length > 20000 ? '…\n${t.terminalOutput.substring(t.terminalOutput.length - 20000)}' : t.terminalOutput;
      children.add(CodeBlock(code: out.trimRight(), maxHeight: 320, highlight: false));
    }
    for (final c in t.content ?? const <Map<String, dynamic>>[]) {
      switch (c['type']) {
        case 'diff':
          final path = normalizeBridgePath('${c['path'] ?? ''}');
          children.add(Row(children: [
            Expanded(child: Text(path, style: TextStyle(fontSize: 11.5, color: scheme.outline), overflow: TextOverflow.ellipsis)),
            if (c['oldText'] == null) Text('新檔案', style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: scheme.success)),
          ]));
          children.add(DiffView(lines: lineDiff(c['oldText'] as String?, c['newText'] as String? ?? ''), maxHeight: 360));
        case 'content':
          final block = c['content'] as Map<String, dynamic>? ?? const {};
          if (block['type'] == 'image') {
            children.add(BlockImage(block));
          } else {
            final text = blockText(block).trim();
            if (text.isEmpty || text == excludeText || (t.terminalOutput.isNotEmpty && text == t.terminalOutput.trim())) continue;
            children.add(_TextResult(text));
          }
        case 'terminal':
          if (t.terminalOutput.isEmpty && t.status == 'in_progress') {
            children.add(Text('執行中…', style: TextStyle(fontSize: 12, color: scheme.outline)));
          }
      }
    }
    final out = t.rawOutput;
    if (children.length == inputOnly || (t.content == null && t.terminalOutput.isEmpty)) {
      if (out is String && out.trim().isNotEmpty) {
        children.add(_TextResult(out.trim()));
      } else if (out is Map && out['formatted_output'] is String && t.terminalOutput.isEmpty) {
        children.add(CodeBlock(code: (out['formatted_output'] as String).trimRight(), maxHeight: 320, highlight: false));
      } else if (out is Map && (out['result'] is Map || out['error'] != null)) {
        children.addAll(_mcpOutput(out, scheme));
      } else if (showInput && arguments.isEmpty && input != null && input is! String && !(input is Map && (input['command'] != null || input.isEmpty))) {
        children.add(CodeBlock(code: const JsonEncoder.withIndent('  ').convert(input), language: 'json', maxHeight: 240));
      }
    }
    final locations = t.locations ?? const <Map<String, dynamic>>[];
    if (locations.isNotEmpty) {
      children.add(Wrap(spacing: 6, runSpacing: 4, children: [
        for (final l in locations.take(8))
          Builder(builder: (context) {
            final path = normalizeBridgePath('${l['path']}');
            return ActionChip(
              visualDensity: VisualDensity.compact,
              avatar: const Icon(Icons.open_in_new_rounded, size: 14),
              label: Text('${folderName(path)}${l['line'] != null ? ':${l['line']}' : ''}', style: const TextStyle(fontSize: 12)),
              onPressed: () => context.push('/file?path=${Uri.encodeQueryComponent(path)}${l['line'] != null ? '&line=${l['line']}' : ''}'),
            );
          }),
      ]));
    }
    if (children.isEmpty && !showEmpty) return const SizedBox.shrink();
    if (children.isEmpty) children.add(Text('（沒有輸出）', style: TextStyle(fontSize: 12, color: scheme.outline)));
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        for (final c in children) Padding(padding: const EdgeInsets.only(top: 6), child: c),
      ]),
    );
  }

  /// An MCP `CallToolResult`, which codex-acp reports only as `rawOutput`.
  List<Widget> _mcpOutput(Map<dynamic, dynamic> out, ColorScheme scheme) {
    final widgets = <Widget>[];
    final error = out['error'];
    if (error != null) {
      widgets.add(SelectableText(error is Map ? '${error['message'] ?? jsonEncode(error)}' : '$error', style: TextStyle(fontSize: 13, color: scheme.error)));
    }
    final result = objectMap(out['result']);
    for (final block in (result['content'] as List? ?? const []).whereType<Map<String, dynamic>>()) {
      final text = blockText(block).trim();
      if (block['type'] == 'image') {
        widgets.add(BlockImage(block));
      } else if (text.isNotEmpty) {
        widgets.add(_TextResult(text));
      }
    }
    if (widgets.isEmpty && result['structuredContent'] != null) {
      widgets.add(CodeBlock(code: const JsonEncoder.withIndent('  ').convert(result['structuredContent']), language: 'json', maxHeight: 320));
    }
    return widgets;
  }
}

class _TextResult extends StatelessWidget {
  const _TextResult(this.text);
  final String text;

  @override
  Widget build(BuildContext context) {
    final fence = RegExp(r'^```(\w*)\n([\s\S]*?)\n?```$').firstMatch(text);
    if (fence != null) return CodeBlock(code: fence.group(2)!, language: fence.group(1), maxHeight: 320, highlight: fence.group(1) != 'console');
    if (text.contains('\n') && text.length > 200) return CodeBlock(code: text, maxHeight: 320, highlight: false);
    return SelectableText(text, style: const TextStyle(fontSize: 13, height: 1.45));
  }
}

class PermissionCard extends StatelessWidget {
  const PermissionCard(this.p, {super.key, required this.controller});
  final PermissionItem p;
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final live = controller.pending[p.requestId];
    final outcome = p.outcome?['outcome'];
    final (IconData icon, Color color, String label) = !p.resolved
        ? (Icons.pending_actions_rounded, scheme.warning, live != null ? '等待你的批准' : '等待批准')
        : outcome == 'cancelled'
            ? (Icons.block_rounded, scheme.outline, p.optionName ?? '已取消')
            : (p.optionName ?? '').toLowerCase().contains('reject') || (p.optionName ?? '').contains('拒') || (p.optionName ?? '').startsWith('No')
                ? (Icons.do_not_disturb_on_outlined, scheme.error, p.optionName ?? '已拒絕')
                : (Icons.verified_user_outlined, scheme.success, p.optionName ?? '已允許');
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 3),
      child: Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: !p.resolved ? color.withValues(alpha: 0.08) : scheme.surfaceContainerLow,
          borderRadius: BorderRadius.circular(CodeawRadii.md),
          border: Border.all(color: !p.resolved ? color.withValues(alpha: 0.45) : scheme.outlineVariant.withValues(alpha: 0.6)),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Icon(icon, size: 18, color: color),
            const SizedBox(width: 8),
            Expanded(child: Text(
              controller.agentId == 'companion' ? companionPermissionTitle(p.toolCall ?? const {}) : p.displayTitle,
              maxLines: 3, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
            )),
          ]),
          const SizedBox(height: 4),
          Padding(
            padding: const EdgeInsets.only(left: 26),
            child: Text('$label${p.by != null ? '（${p.by}）' : ''}', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: color)),
          ),
          if ((p.toolCall?['content'] as List?)?.firstOrNull case {'content': {'text': final String task}}
              when objectMap(objectMap(p.toolCall?['_meta'])['codeaw'])['mcpConfirmation'] == true)
            Material(
              type: MaterialType.transparency,
              child: ExpansionTile(
                initiallyExpanded: !p.resolved && objectMap(objectMap(p.toolCall?['_meta'])['codeaw'])['terminalConfirmation'] == true,
                tilePadding: EdgeInsets.zero,
                title: const Text('檢視授權內容', style: TextStyle(fontSize: 13)),
                children: [SelectableText(task)],
              ),
            ),
          if (live != null) ...[
            const SizedBox(height: 8),
            PermissionPreview(request: live, controller: controller),
            PermissionButtons(req: live, controller: controller),
          ],
        ]),
      ),
    );
  }
}

class PermissionButtons extends StatelessWidget {
  const PermissionButtons({super.key, required this.req, required this.controller});
  final PendingRequest req;
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Wrap(spacing: 8, runSpacing: 6, children: [
      for (final o in req.options)
        switch (o['kind']) {
          'allow_once' => FilledButton(onPressed: () => controller.answerPermission(req, '${o['optionId']}'), child: Text('${o['name']}')),
          'allow_always' => FilledButton.tonal(onPressed: () => controller.answerPermission(req, '${o['optionId']}'), child: Text('${o['name']}')),
          _ => OutlinedButton(
              style: OutlinedButton.styleFrom(foregroundColor: scheme.error),
              onPressed: () => controller.answerPermission(req, '${o['optionId']}'),
              child: Text('${o['name']}'),
            ),
        },
    ]);
  }
}

/// The user's answer to a background question, next to the question it belongs to.
class _QuestionAnswer extends StatelessWidget {
  const _QuestionAnswer(this.m);
  final MessageItem m;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Row(mainAxisSize: MainAxisSize.min, children: [
        Icon(Icons.reply_rounded, size: 14, color: scheme.onSurfaceVariant),
        const SizedBox(width: 4),
        Flexible(
          child: Text('${m.answer!['question'] ?? ''}', maxLines: 3, overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12, color: scheme.onSurfaceVariant)),
        ),
      ]),
      const SizedBox(height: 4),
      Text(switch (m.answer!['action']) { 'accept' => m.answerText, 'decline' => '略過這個問題', _ => '取消這個問題' }),
    ]);
  }
}

class ElicitationCard extends StatelessWidget {
  const ElicitationCard(this.e, {super.key, required this.controller});
  final ElicitationItem e;
  final SessionController controller;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final live = controller.pending[e.requestId];
    final message = e.request?['message'] as String? ?? '需要你的回覆';
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 3),
      child: Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: e.resolved ? scheme.surfaceContainerLow : scheme.tertiaryContainer.withValues(alpha: 0.4),
          borderRadius: BorderRadius.circular(CodeawRadii.md),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Icon(Icons.help_outline_rounded, size: 18, color: scheme.tertiary),
            const SizedBox(width: 8),
            Expanded(child: Text(message, style: const TextStyle(fontWeight: FontWeight.w500))),
          ]),
          const SizedBox(height: 4),
          if (e.resolved)
            Text(
              '${e.expired ? '已過期' : switch (e.action) { 'accept' => e.answer == null ? '已回覆' : '已回覆：${e.answer is List ? (e.answer as List).join('、') : e.answer}', 'decline' => '已略過', _ => '已取消' }}${e.by != null ? '（${e.by}）' : ''}',
              style: TextStyle(fontSize: 12, color: scheme.outline),
            )
          else if (live != null) ...[
            if (e.background)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Text('Agent 正繼續工作，可以稍後回答', style: TextStyle(fontSize: 12, color: scheme.onSurfaceVariant)),
              ),
            Align(
              alignment: Alignment.centerLeft,
              child: FilledButton.icon(
                icon: const Icon(Icons.edit_note_rounded),
                label: const Text('回答'),
                onPressed: () => showElicitationSheet(context, controller, live),
              ),
            ),
          ],
        ]),
      ),
    );
  }
}
