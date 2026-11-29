import 'package:flutter/material.dart';

import '../../data/models.dart';
import 'adaptive.dart';
import 'app_theme.dart';

/// Result returned by [showAutoAcceptSheet]; null return means the sheet was dismissed.
typedef AutoAcceptPick = ({AutoAcceptMode? mode});

/// Adaptive sheet for selecting a bridge-side auto-accept level (or inheriting a default).
Future<AutoAcceptPick?> showAutoAcceptSheet(
  BuildContext context, {
  required String title,
  String? subtitle,
  required AutoAcceptMode? selected,
  String? inheritLabel,
  String? inheritSummary,
}) {
  return showAdaptiveSheet<AutoAcceptPick>(
    context: context,
    builder: (ctx) => _AutoAcceptSheet(
      title: title,
      subtitle: subtitle,
      selected: selected,
      inheritLabel: inheritLabel,
      inheritSummary: inheritSummary,
    ),
  );
}

class _AutoAcceptSheet extends StatelessWidget {
  const _AutoAcceptSheet({
    required this.title,
    required this.selected,
    this.subtitle,
    this.inheritLabel,
    this.inheritSummary,
  });

  final String title;
  final String? subtitle;
  final AutoAcceptMode? selected;
  final String? inheritLabel;
  final String? inheritSummary;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * .75,
        ),
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 12),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Container(
                    width: 36,
                    height: 36,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: scheme.surfaceContainerHigh,
                      borderRadius: BorderRadius.circular(CodeawRadii.sm + 2),
                    ),
                    child: Icon(
                      Icons.bolt_rounded,
                      size: 19,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(title, style: theme.textTheme.titleMedium),
                        if (subtitle case final String text)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              text,
                              style: TextStyle(
                                fontSize: 13,
                                height: 1.35,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
            if (inheritLabel != null) ...[
              _AutoAcceptRow(
                name: inheritLabel!,
                summary: inheritSummary,
                selected: selected == null,
                onTap: () => Navigator.pop<AutoAcceptPick>(context, (mode: null)),
              ),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                child: Divider(height: 1, color: scheme.outlineVariant),
              ),
            ],
            for (final mode in AutoAcceptMode.values)
              _AutoAcceptRow(
                name: mode.label,
                summary: mode.description,
                selected: selected == mode,
                warning: mode == AutoAcceptMode.all,
                onTap: () => Navigator.pop<AutoAcceptPick>(context, (mode: mode)),
              ),
          ],
        ),
      ),
    );
  }
}

class _AutoAcceptRow extends StatelessWidget {
  const _AutoAcceptRow({
    required this.name,
    required this.selected,
    required this.onTap,
    this.summary,
    this.warning = false,
  });

  final String name;
  final String? summary;
  final bool selected;
  final bool warning;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Semantics(
        selected: selected,
        button: true,
        child: Material(
          color: selected
              ? scheme.secondaryContainer.withValues(alpha: dark ? .55 : .75)
              : Colors.transparent,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(CodeawRadii.md),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          name,
                          style: TextStyle(
                            fontSize: 15,
                            height: 1.3,
                            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                            color: warning && selected
                                ? scheme.warning
                                : scheme.onSurface,
                          ),
                        ),
                        if (summary != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              summary!,
                              maxLines: 3,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 13,
                                height: 1.35,
                                color: scheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 12),
                  SizedBox(
                    width: 22,
                    child: selected
                        ? Icon(
                            Icons.check_rounded,
                            size: 20,
                            color: warning ? scheme.warning : scheme.primary,
                          )
                        : null,
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
