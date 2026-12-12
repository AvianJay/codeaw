import 'package:flutter/material.dart';

import '../../data/models.dart';

/// Labels are presentation only. Even aliases that look alike have distinct routes.
String companionModelLabel(String id) {
  final leaf = id.split('/').last;
  if (leaf.isEmpty) return id;
  final parts = leaf
      .replaceAll(RegExp(r'(?<=\d)-(?=\d(?:-|$))'), '.')
      .split('-');
  const names = {
    'gpt': 'GPT',
    'glm': 'GLM',
    'deepseek': 'DeepSeek',
    'chatgpt': 'ChatGPT',
    'ai': 'AI',
  };
  return parts
      .map(
        (s) =>
            names[s.toLowerCase()] ??
            (s.isEmpty ? '' : '${s[0].toUpperCase()}${s.substring(1)}'),
      )
      .join(' ');
}

class CompanionModelPicker extends StatefulWidget {
  const CompanionModelPicker({
    super.key,
    required this.option,
    required this.custom,
  });
  final ConfigOption option;
  final VoidCallback custom;

  @override
  State<CompanionModelPicker> createState() => _CompanionModelPickerState();
}

class _CompanionModelPickerState extends State<CompanionModelPicker> {
  String query = '';
  bool all = false;
  late final current = '${widget.option.currentValue}';
  late final models =
      <String, String>{
            if (current.isNotEmpty) current: widget.option.currentLabel,
            for (final v in widget.option.values) v.value: v.name,
          }.entries
          .map(
            (e) => (
              id: e.key,
              label: e.value == e.key ? companionModelLabel(e.key) : e.value,
            ),
          )
          .toList()
        ..sort((a, b) {
          if (a.id == b.id) return 0;
          if (a.id == current) return -1;
          if (b.id == current) return 1;
          if (a.id.contains('/') != b.id.contains('/')) {
            return a.id.contains('/') ? 1 : -1;
          }
          return b.label.compareTo(a.label);
        });
  // Keep everyday choices stable without inventing unsupported model IDs.
  // Prefer the direct route; all other aliases remain searchable.
  late final favorites = {
    if (current.isNotEmpty) models.first,
    for (final pattern in [
      r'^claude-opus-\d+(?:[-.]\d+)?$',
      r'^claude-sonnet-\d+(?:[-.]\d+)?$',
      r'^claude-haiku-\d+(?:[-.]\d+)?$',
      r'^gpt-\d+(?:\.\d+)?$',
      r'^gpt-.*-mini$',
      r'^gemini-.*-pro$',
      r'^gemini-.*-flash$',
    ])
      ?models
          .where((m) => RegExp(pattern).hasMatch(m.id.split('/').last))
          .firstOrNull,
  }.toList();

  static String normalize(String s) =>
      s.toLowerCase().replaceAll(RegExp(r'[\s./_-]'), '');
  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final terms = query.split(RegExp(r'\s+')).map(normalize);
    final matches = models
        .where(
          (m) => terms.every(
            (term) =>
                normalize(m.label).contains(term) ||
                normalize(m.id).contains(term),
          ),
        )
        .toList();
    final short = !all && query.isEmpty && matches.length > 9;
    final visible = short
        ? (favorites.length > 1 ? favorites : matches.take(6).toList())
        : matches;
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * .72,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 4, 12, 8),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      '模型',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                  ),
                  TextButton(onPressed: widget.custom, child: const Text('自訂')),
                  IconButton(
                    tooltip: '關閉',
                    icon: const Icon(Icons.close_rounded),
                    onPressed: () => Navigator.pop(context),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
              child: TextField(
                decoration: const InputDecoration(
                  prefixIcon: Icon(Icons.search_rounded),
                  hintText: '搜尋模型',
                  isDense: true,
                ),
                onChanged: (s) => setState(() => query = s.trim()),
              ),
            ),
            Flexible(
              child: ListView.builder(
                key: ValueKey((query, all)),
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                itemCount: visible.length + (short || visible.isEmpty ? 1 : 0),
                itemBuilder: (context, i) {
                  if (visible.isEmpty) {
                    return const Center(
                      child: Padding(
                        padding: EdgeInsets.all(20),
                        child: Text('找不到模型'),
                      ),
                    );
                  }
                  if (i == visible.length) {
                    return TextButton(
                      onPressed: () => setState(() => all = true),
                      child: Text('顯示全部 ${models.length} 個模型'),
                    );
                  }
                  final m = visible[i];
                  final selected = m.id == current;
                  final route = m.id.contains('/')
                      ? m.id.substring(0, m.id.lastIndexOf('/'))
                      : null;
                  return Tooltip(
                    message: m.id,
                    child: ListTile(
                      key: ValueKey(m.id),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(12),
                      ),
                      selected: selected,
                      selectedTileColor: scheme.secondaryContainer.withValues(
                        alpha: .45,
                      ),
                      title: Text(
                        m.label,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                      subtitle: route == null
                          ? null
                          : Text(
                              route,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                      trailing: selected
                          ? const Icon(Icons.check_rounded)
                          : null,
                      onTap: () => Navigator.pop(context, m.id),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
