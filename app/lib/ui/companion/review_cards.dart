import 'package:flutter/material.dart';

import '../../app_state.dart';
import '../../data/companion.dart';
import '../../data/session_controller.dart';
import '../common/app_theme.dart';
import '../common/error_text.dart';

/// Inline review card for a pending memory suggestion proposed by the companion.
class CompanionMemoryProposalCard extends StatefulWidget {
  const CompanionMemoryProposalCard({
    super.key,
    required this.controller,
    required this.card,
  });
  final SessionController controller;
  final Map<String, dynamic> card;

  @override
  State<CompanionMemoryProposalCard> createState() =>
      _CompanionMemoryProposalCardState();
}

class _CompanionMemoryProposalCardState
    extends State<CompanionMemoryProposalCard> {
  bool _busy = false;
  String? _resolved;
  String? _error;

  Future<void> _decide(CompanionApi api, bool accept) async {
    final id = widget.card['proposalId'] as String?;
    if (_busy || id == null || id.isEmpty) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await api.reviewMemory(id, accept);
      if (mounted) {
        setState(() => _resolved = accept ? '已接受記憶變更' : '已捨棄這項建議');
      }
    } catch (e) {
      if (mounted) {
        final msg = errorText('$e');
        if (msg.contains('No such pending suggestion')) {
          setState(() => _resolved = '這項記憶建議已在其他地方處理');
        } else {
          setState(() => _error = msg);
        }
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = AppScope.of(context).companion;
    if (api == null || !identical(api.client, widget.controller.client)) {
      return const SizedBox.shrink();
    }
    final scheme = Theme.of(context).colorScheme;
    final op = widget.card['op'] as String? ?? 'write';
    final name = widget.card['name'] as String? ?? '';
    final description = widget.card['description'] as String?;
    final body = widget.card['body'] as String?;
    final when = widget.card['when'] as String?;
    final title = switch (op) {
      'delete' => '要忘記這筆記憶嗎？',
      'profile' => '要更新核心檔案嗎？',
      _ => '要記住這件事嗎？',
    };
    return Card.outlined(
      margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(CodeawRadii.lg),
        side: BorderSide(color: scheme.outlineVariant.withValues(alpha: .8)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.psychology_alt_outlined,
                    size: 18, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              [
                name,
                if (description != null && description.isNotEmpty) description,
                if (when != null && when.isNotEmpty) '日期：$when',
              ].join(' · '),
              style: TextStyle(fontSize: 12.5, color: scheme.onSurfaceVariant),
            ),
            if (body != null && body.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(
                body,
                maxLines: 6,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13.5, height: 1.4),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 6),
              Text(_error!,
                  style: TextStyle(fontSize: 12.5, color: scheme.error)),
            ],
            const SizedBox(height: 10),
            if (_resolved != null)
              Text(
                _resolved!,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w500,
                  color: scheme.primary,
                ),
              )
            else
              Wrap(
                spacing: 8,
                children: [
                  FilledButton.tonal(
                    onPressed: _busy ? null : () => _decide(api, true),
                    child: Text(op == 'delete' ? '確認忘記' : '接受'),
                  ),
                  TextButton(
                    onPressed: _busy ? null : () => _decide(api, false),
                    child: const Text('捨棄'),
                  ),
                ],
              ),
          ],
        ),
      ),
    );
  }
}

/// Inline approval card for a schedule draft proposed by the companion.
class CompanionScheduleDraftCard extends StatefulWidget {
  const CompanionScheduleDraftCard({
    super.key,
    required this.controller,
    required this.card,
  });
  final SessionController controller;
  final Map<String, dynamic> card;

  @override
  State<CompanionScheduleDraftCard> createState() =>
      _CompanionScheduleDraftCardState();
}

class _CompanionScheduleDraftCardState
    extends State<CompanionScheduleDraftCard> {
  bool _busy = false;
  String? _resolved;
  String? _error;

  Future<void> _approve(CompanionApi api) async {
    final id = widget.card['scheduleId'] as String?;
    final reviewId = widget.card['reviewId'] as String?;
    if (_busy || id == null || reviewId == null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await api.approveSchedule(id, reviewId);
      if (mounted) setState(() => _resolved = '已核准並啟用排程');
    } catch (e) {
      if (mounted) {
        final msg = errorText('$e');
        if (msg.contains('already reviewed') || msg.contains('changed')) {
          setState(() => _resolved = '這個排程草稿已被處理或修改');
        } else {
          setState(() => _error = msg);
        }
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _delete(CompanionApi api) async {
    final id = widget.card['scheduleId'] as String?;
    if (_busy || id == null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await api.deleteSchedule(id);
      if (mounted) setState(() => _resolved = '已刪除排程草稿');
    } catch (e) {
      if (mounted) setState(() => _error = errorText('$e'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = AppScope.of(context).companion;
    if (api == null || !identical(api.client, widget.controller.client)) {
      return const SizedBox.shrink();
    }
    final scheme = Theme.of(context).colorScheme;
    final label = widget.card['label'] as String? ?? '排程提醒';
    final whenText = widget.card['whenText'] as String? ?? '';
    final prompt = widget.card['prompt'] as String? ?? '';
    final silent = widget.card['silentAllowed'] == true;
    return Card.outlined(
      margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(CodeawRadii.lg),
        side: BorderSide(color: scheme.outlineVariant.withValues(alpha: .8)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.alarm_add_rounded, size: 18, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '要啟用排程「$label」嗎？',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
              ],
            ),
            if (whenText.isNotEmpty || silent) ...[
              const SizedBox(height: 6),
              Text(
                [
                  if (whenText.isNotEmpty) whenText,
                  if (silent) '沒事時可靜默不打擾',
                ].join(' · '),
                style: TextStyle(fontSize: 12.5, color: scheme.onSurfaceVariant),
              ),
            ],
            if (prompt.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(
                prompt,
                maxLines: 5,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13.5, height: 1.4),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 6),
              Text(_error!,
                  style: TextStyle(fontSize: 12.5, color: scheme.error)),
            ],
            const SizedBox(height: 10),
            if (_resolved != null)
              Text(
                _resolved!,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w500,
                  color: scheme.primary,
                ),
              )
            else
              Wrap(
                spacing: 8,
                children: [
                  FilledButton.tonal(
                    onPressed: _busy ? null : () => _approve(api),
                    child: const Text('核准啟用'),
                  ),
                  TextButton(
                    onPressed: _busy ? null : () => _delete(api),
                    child: const Text('刪除草稿'),
                  ),
                ],
              ),
          ],
        ),
      ),
    );
  }
}
