import 'package:flutter/material.dart';

import '../../data/plan.dart';
import '../../data/timeline.dart';
import '../common/app_theme.dart';

/// Vertical checklist shared by the sticky [PlanPanel] and inline [StepsToolCard].
class PlanStepList extends StatelessWidget {
  const PlanStepList(this.steps, {super.key});

  final List<PlanStep> steps;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final step in steps)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Semantics(
              label: '${step.statusLabel}：${step.title}',
              excludeSemantics: true,
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 1),
                    child: Icon(
                      switch (step.status) {
                        PlanStepStatus.completed => Icons.check_circle_rounded,
                        PlanStepStatus.inProgress => Icons.radio_button_checked_rounded,
                        PlanStepStatus.failed => Icons.cancel_rounded,
                        PlanStepStatus.skipped => Icons.remove_circle_outline_rounded,
                        PlanStepStatus.pending => Icons.radio_button_unchecked_rounded,
                      },
                      size: 16,
                      color: switch (step.status) {
                        PlanStepStatus.completed => scheme.success,
                        PlanStepStatus.inProgress => scheme.primary,
                        PlanStepStatus.failed => scheme.error,
                        PlanStepStatus.skipped || PlanStepStatus.pending => scheme.outline,
                      },
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text.rich(
                      TextSpan(
                        children: [
                          TextSpan(
                            text: step.title,
                            style: TextStyle(
                              decoration: step.isDoneOrSkipped ? TextDecoration.lineThrough : null,
                              decorationColor: scheme.outline,
                              fontWeight: step.isInProgress
                                  ? FontWeight.w600
                                  : step.isFailed
                                  ? FontWeight.w500
                                  : FontWeight.w400,
                              color: switch (step.status) {
                                PlanStepStatus.completed || PlanStepStatus.skipped => scheme.outline,
                                PlanStepStatus.failed => scheme.error,
                                PlanStepStatus.inProgress || PlanStepStatus.pending => scheme.onSurface,
                              },
                            ),
                          ),
                          if (step.isSkipped)
                            TextSpan(
                              text: '  已略過',
                              style: TextStyle(fontSize: 11.5, color: scheme.outline),
                            ),
                          if (step.isFailed)
                            TextSpan(
                              text: '  失敗',
                              style: TextStyle(fontSize: 11.5, color: scheme.error),
                            ),
                        ],
                      ),
                      style: const TextStyle(fontSize: 13, height: 1.4),
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}

/// Sticky banner at the top of the conversation showing the session's current plan.
class PlanPanel extends StatefulWidget {
  const PlanPanel(this.checklist, {super.key});

  final PlanChecklist checklist;

  @override
  State<PlanPanel> createState() => _PlanPanelState();
}

class _PlanPanelState extends State<PlanPanel> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final checklist = widget.checklist;
    if (checklist.isEmpty) return const SizedBox.shrink();
    final scheme = Theme.of(context).colorScheme;
    final total = checklist.total;
    final done = checklist.completed + checklist.skipped;
    final summary = checklist.summary;
    final summaryIsError = checklist.inProgress.isEmpty && checklist.failed > 0;
    final iconColor = checklist.failed > 0
        ? scheme.error
        : checklist.allFinished
        ? scheme.success
        : scheme.primary;
    // In the page's column above the conversation, so it never covers a message;
    // kept as short as a single line so the conversation keeps its room.
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
      child: Material(
        color: scheme.surfaceContainerLow,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(CodeawRadii.md),
          side: BorderSide(color: scheme.outlineVariant.withValues(alpha: .7)),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () => setState(() => _open = !_open),
          child: Stack(
            children: [
              Padding(
                padding: EdgeInsets.fromLTRB(12, 7, 8, _open ? 12 : 7),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(Icons.checklist_rounded, size: 18, color: iconColor),
                        const SizedBox(width: 8),
                        Text.rich(
                          TextSpan(
                            children: [
                              TextSpan(text: '計畫 ${checklist.progressLabel}'),
                              if (checklist.failed > 0)
                                TextSpan(
                                  text: ' · ${checklist.failed} 項失敗',
                                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.normal, color: scheme.error),
                                ),
                            ],
                          ),
                          style: TextStyle(
                            fontWeight: FontWeight.w600,
                            fontSize: 13,
                            color: scheme.onSurface,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                        const SizedBox(width: 10),
                        if (!_open && summary != null)
                          Expanded(
                            child: Text(
                              summary,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 13, color: summaryIsError ? scheme.error : scheme.onSurfaceVariant),
                            ),
                          )
                        else
                          const Spacer(),
                        const SizedBox(width: 4),
                        Icon(_open ? Icons.expand_less_rounded : Icons.expand_more_rounded, size: 20, color: scheme.outline),
                      ],
                    ),
                    if (_open)
                      ConstrainedBox(
                        constraints: const BoxConstraints(maxHeight: 260),
                        child: SingleChildScrollView(
                          child: PlanStepList(checklist.steps),
                        ),
                      ),
                  ],
                ),
              ),
              // Progress along the bottom edge; drawn, not a progress indicator, since it never animates.
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                height: 2.5,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    ColoredBox(color: scheme.surfaceContainerHighest),
                    FractionallySizedBox(
                      alignment: Alignment.centerLeft,
                      widthFactor: total == 0 ? 0 : done / total,
                      child: ColoredBox(
                        color: checklist.failed > 0
                            ? scheme.error
                            : checklist.allFinished
                            ? scheme.success
                            : scheme.primary,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Inline checklist card for `update_steps` / `update_plan` / `TodoWrite` tool calls.
class StepsToolCard extends StatefulWidget {
  const StepsToolCard(this.tool, {super.key, required this.checklist, this.extraDetails, this.footer});

  final ToolItem tool;
  final PlanChecklist checklist;
  final Widget? extraDetails;
  final Widget? footer;

  @override
  State<StepsToolCard> createState() => _StepsToolCardState();
}

class _StepsToolCardState extends State<StepsToolCard> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final t = widget.tool;
    final checklist = widget.checklist;
    final scheme = Theme.of(context).colorScheme;
    final status = t.status ?? 'pending';
    final Widget statusIcon = switch (status) {
      'completed' => Icon(Icons.check_circle_rounded, size: 16, color: scheme.success),
      'failed' => Icon(Icons.cancel_rounded, size: 16, color: scheme.error),
      _ => const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 1.8)),
    };
    final iconColor = checklist.failed > 0
        ? scheme.error
        : checklist.inProgress.isNotEmpty
        ? scheme.primary
        : checklist.allFinished
        ? scheme.success
        : scheme.onSurfaceVariant;
    final summary = checklist.summary;
    final summaryIsError = checklist.inProgress.isEmpty && checklist.failed > 0;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 2),
      child: Material(
        color: _open ? scheme.surfaceContainer : scheme.surfaceContainerLow,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(CodeawRadii.md)),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            InkWell(
              onTap: () => setState(() => _open = !_open),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 9, 10, 9),
                child: Row(
                  children: [
                    Icon(Icons.checklist_rounded, size: 17, color: iconColor),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text.rich(
                            TextSpan(
                              children: [
                                TextSpan(text: '步驟 ${checklist.progressLabel}'),
                                if (checklist.failed > 0)
                                  TextSpan(
                                    text: ' · ${checklist.failed} 項失敗',
                                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.normal, color: scheme.error),
                                  ),
                              ],
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 13.5,
                              fontWeight: FontWeight.w500,
                              fontFeatures: [FontFeature.tabularFigures()],
                            ),
                          ),
                          if (!_open && summary != null)
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: Text(
                                summary,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(fontSize: 12, color: summaryIsError ? scheme.error : scheme.onSurfaceVariant),
                              ),
                            ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 6),
                    statusIcon,
                    const SizedBox(width: 4),
                    Icon(_open ? Icons.expand_less_rounded : Icons.expand_more_rounded, size: 18, color: scheme.outline),
                  ],
                ),
              ),
            ),
            if (_open) ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                child: PlanStepList(checklist.steps),
              ),
              ?widget.extraDetails,
            ],
            ?widget.footer,
          ],
        ),
      ),
    );
  }
}
