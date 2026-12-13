import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/execution_view.dart';
import '../../data/session_controller.dart';
import '../common/adaptive.dart';
import '../companion/persona_files.dart';
import '../usage/run_activity.dart';

Future<void> showExecutionOptions(
  BuildContext context,
  SessionController controller, {
  bool companionSettings = false,
}) async {
  final app = AppScope.read(context);
  final selected = app.executionView(controller.agentId);
  final result = await showAdaptiveSheet<Object>(
    context: context,
    builder: (ctx) => SafeArea(
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.fromLTRB(12, 0, 12, 16),
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
            child: Text('顯示方式', style: Theme.of(ctx).textTheme.titleMedium),
          ),
          for (final v in ExecutionView.values)
            ListTile(
              selected: v == selected,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(14),
              ),
              selectedTileColor: Theme.of(
                ctx,
              ).colorScheme.secondaryContainer.withValues(alpha: .5),
              leading: Icon(switch (v) {
                ExecutionView.minimal => Icons.short_text_rounded,
                ExecutionView.summary => Icons.view_agenda_outlined,
                ExecutionView.detailed => Icons.format_list_bulleted_rounded,
              }),
              title: Text(v.label),
              subtitle: Text(v.description),
              trailing: v == selected ? const Icon(Icons.check_rounded) : null,
              onTap: () => Navigator.pop(ctx, v),
            ),
          const Divider(),
          if (controller.client.supportsRunActivity)
            ListTile(
              leading: const Icon(Icons.history_rounded),
              title: const Text('執行紀錄'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () =>
                  Navigator.pop(ctx, runRoute(session: controller.sessionId)),
            ),
          if (companionSettings)
            ListTile(
              leading: const Icon(Icons.settings_outlined),
              title: const Text('夥伴設定'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => Navigator.pop(ctx, '/companion/manage?tab=settings'),
            ),
        ],
      ),
    ),
  );
  if (!context.mounted) return;
  if (result is String) {
    context.push(result);
  }
  if (result is ExecutionView && result != selected) {
    try {
      await app.setExecutionView(controller.agentId, result);
    } catch (_) {
      if (context.mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('這次已套用，無法儲存偏好')));
      }
    }
  }
}

/// Inspect the original request without sending a decision or inferring an authorization.
class PermissionPreview extends StatelessWidget {
  const PermissionPreview({
    super.key,
    required this.request,
    required this.controller,
    this.detail,
  });
  final PendingRequest request;
  final SessionController controller;
  final String? detail;
  @override
  Widget build(BuildContext context) {
    final tool = request.toolCall;
    final meta = (tool['_meta'] as Map?)?['codeaw'];
    final effects = meta is Map ? meta['effects'] : null;
    final kind = tool['kind'];
    const labels = {
      'read': '讀取',
      'write': '寫入',
      'persist': '永久儲存',
      'edit': '編輯',
      'remove': '移除',
      'delete': '刪除',
      'execute': '執行',
      'network': '網路',
      'fetch': '網路',
      'share': '分享',
      'move': '移動',
    };
    final scope = effects is List && effects.isNotEmpty
        ? effects.map((e) => labels[e] ?? '$e').join('、')
        : labels[kind] ?? '工具請求';
    final input = tool['rawInput'];
    final changes = meta is Map && meta['capability'] == 'companion.persona.update' && input is Map
        ? personaChanges(input)
        : null;
    final summary = changes ?? detail;
    final persistent = request.options.any((o) => o['kind'] == 'allow_always');
    return ListTile(
      contentPadding: EdgeInsets.zero,
      dense: true,
      leading: const Icon(Icons.policy_outlined, size: 19),
      title: Text('檢視授權範圍 · $scope'),
      subtitle: summary == null
          ? null
          : Text(summary, maxLines: 2, overflow: TextOverflow.ellipsis),
      trailing: const Icon(Icons.chevron_right),
      onTap: () => showAdaptiveSheet<void>(
        context: context,
        builder: (ctx) => SafeArea(
          child: ListView(
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(24, 4, 24, 24),
            children: [
              Text(request.title, style: Theme.of(ctx).textTheme.titleMedium),
              const SizedBox(height: 12),
              SelectableText(
                [
                  scope,
                  controller.sessionId,
                  if (controller.cwd.isNotEmpty) controller.cwd,
                ].join('\n'),
              ),
              if (persistent)
                const Padding(
                  padding: EdgeInsets.only(top: 12),
                  child: Text('「持續允許」可能套用到後續請求。若只同意這次，請選單次允許。'),
                ),
              const Divider(height: 28),
              if (changes != null) ...[
                const Text('以下變更會套用到所有夥伴對話，未列出的欄位會保留。'),
                const SizedBox(height: 8),
                SelectableText(changes),
                const Divider(height: 28),
              ],
              SelectableText(
                const JsonEncoder.withIndent('  ').convert({
                  '輸入': ?input,
                  if (tool['locations'] != null) '位置': tool['locations'],
                  if (tool['content'] != null) '內容': tool['content'],
                  if (input == null && detail != null) '摘要': detail,
                  if (input == null &&
                      detail == null &&
                      tool['content'] == null)
                    '提示': '未提供完整參數',
                }),
                style: const TextStyle(fontFamily: 'monospace', fontSize: 13),
              ),
              TextButton(
                onPressed: () => Navigator.pop(ctx),
                child: const Text('返回'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
