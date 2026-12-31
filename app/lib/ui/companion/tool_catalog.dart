import 'package:flutter/material.dart';

import '../../data/companion.dart';
import '../common/error_text.dart';

class ToolCatalog extends StatefulWidget {
  const ToolCatalog({super.key, required this.api});
  final CompanionApi api;

  @override
  State<ToolCatalog> createState() => _ToolCatalogState();
}

class _ToolCatalogState extends State<ToolCatalog> {
  late Future<CompanionCatalog> _load = widget.api.catalog();
  String _query = '';

  void _refresh() => setState(() => _load = widget.api.catalog());

  Future<void> _openSkill(CompanionSkill skill) async {
    try {
      final doc = await widget.api.readSkill(skill.id);
      if (!mounted) return;
      final body = doc['body'] as String? ??
          ((doc['steps'] as List?)?.map((s) => '- $s').join('\n') ?? '');
      if (skill.editable) {
        await _editSkill(existing: (id: skill.id, title: skill.title, description: skill.description, body: body));
        return;
      }
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(skill.title),
          content: SingleChildScrollView(child: SelectableText(body)),
          actions: [TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('關閉'))],
        ),
      );
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(errorText('$e'))));
    }
  }

  Future<void> _editSkill({({String id, String title, String description, String body})? existing}) async {
    final idCtrl = TextEditingController(text: existing?.id ?? '');
    final titleCtrl = TextEditingController(text: existing?.title ?? '');
    final descCtrl = TextEditingController(text: existing?.description ?? '');
    final bodyCtrl = TextEditingController(text: existing?.body ?? '');
    final action = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(existing == null ? '新增自訂技能' : '編輯技能'),
        content: SingleChildScrollView(
          child: SizedBox(
            width: 440,
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              TextField(
                controller: idCtrl,
                enabled: existing == null,
                decoration: const InputDecoration(labelText: '技能 ID（小寫英文與連字號）', hintText: 'release-check'),
              ),
              const SizedBox(height: 8),
              TextField(controller: titleCtrl, decoration: const InputDecoration(labelText: '標題', hintText: '發版前檢查')),
              const SizedBox(height: 8),
              TextField(controller: descCtrl, decoration: const InputDecoration(labelText: '簡短說明')),
              const SizedBox(height: 8),
              TextField(controller: bodyCtrl, minLines: 5, maxLines: 12, decoration: const InputDecoration(labelText: 'Markdown 技能步驟')),
            ]),
          ),
        ),
        actions: [
          if (existing != null)
            TextButton(onPressed: () => Navigator.pop(ctx, 'delete'), child: const Text('刪除')),
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, 'save'), child: const Text('儲存')),
        ],
      ),
    );
    final id = idCtrl.text.trim(), title = titleCtrl.text.trim(), desc = descCtrl.text.trim(), body = bodyCtrl.text.trim();
    for (final c in [idCtrl, titleCtrl, descCtrl, bodyCtrl]) {
      c.dispose();
    }
    if (!mounted || action == null) return;
    try {
      if (action == 'delete' && existing != null) {
        await widget.api.deleteSkill(existing.id);
      } else if (action == 'save') {
        await widget.api.writeSkill(id: id, title: title, description: desc, body: body);
      }
      _refresh();
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(errorText('$e'))));
    }
  }

  @override
  void didUpdateWidget(ToolCatalog oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.api != widget.api) _load = widget.api.catalog();
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
          child: Row(
            children: [
              Expanded(
                child: TextField(
                  decoration: const InputDecoration(prefixIcon: Icon(Icons.search), hintText: '搜尋技能、工具或能力'),
                  onChanged: (text) => setState(() => _query = text.trim().toLowerCase()),
                ),
              ),
              IconButton(
                onPressed: () => _editSkill(),
                icon: const Icon(Icons.add_circle_outline_rounded),
                tooltip: '新增自訂技能',
              ),
              IconButton(onPressed: _refresh, icon: const Icon(Icons.refresh), tooltip: '重新整理工具'),
            ],
          ),
        ),
        Expanded(
          child: FutureBuilder(
            future: _load,
            builder: (context, snap) {
              if (snap.hasError) {
                return Center(child: Text(errorText('${snap.error!}')));
              }
              final catalog = snap.data;
              if (catalog == null) {
                return const Center(child: CircularProgressIndicator());
              }
              final tools = catalog.tools
                  .where((t) => '${t.name} ${t.id} ${t.capability}'.toLowerCase().contains(_query))
                  .toList();
              return ListenableBuilder(
                listenable: widget.api,
                builder: (context, _) {
                  final skills = (widget.api.info?.skills ?? const <CompanionSkill>[])
                      .where((s) => '${s.title} ${s.id} ${s.description}'.toLowerCase().contains(_query))
                      .toList();
                  return ListView.builder(
                    padding: const EdgeInsets.only(bottom: 24),
                    itemCount: tools.length + skills.length + 1,
                    itemBuilder: (context, i) {
                      if (i == 0) {
                        return Padding(
                          padding: const EdgeInsets.all(16),
                          child: Text(
                            tools.isEmpty && skills.isEmpty
                                ? '沒有符合的技能或工具'
                                : catalog.discovered
                                ? 'MCP 工具來自主聊天上次連線。實際權限依本次工作與聊天模式而定。'
                                : '主聊天執行後才會列出 MCP 工具。檢視清單不會啟動外部程式。',
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        );
                      }
                      if (i <= skills.length) {
                        final skill = skills[i - 1];
                        final sourceLabel = switch (skill.source) {
                          'user' => '自訂技能',
                          'agents' => '本機代理技能',
                          _ => '內建技能',
                        };
                        return ListTile(
                          leading: Icon(skill.editable ? Icons.edit_note_rounded : Icons.auto_stories_outlined),
                          title: Text(skill.title),
                          subtitle: Text('$sourceLabel · ${skill.id}\n${skill.description}'),
                          trailing: skill.editable ? const Icon(Icons.chevron_right) : null,
                          onTap: () => _openSkill(skill),
                        );
                      }
                      return ToolTile(tool: tools[i - skills.length - 1]);
                    },
                  );
                },
              );
            },
          ),
        ),
      ],
    );
  }
}

class ToolTile extends StatelessWidget {
  const ToolTile({super.key, required this.tool});
  final CompanionTool tool;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final source = switch (tool.source) {
      'native' => '本機',
      'bridge' => '橋接器',
      'provider' => '模型服務',
      _ => 'MCP',
    };
    final risk = switch (tool.risk) {
      'low' => '低風險',
      'medium' => '中風險',
      'high' => '高風險',
      _ => '風險未知',
    };
    final detail = !tool.available
        ? switch (tool.reason) {
            'no_isolation' => '此舊版 bridge 未啟用腳本執行',
            'disabled' => '已於工具分組停用',
            'not_found' => '找不到執行環境',
            'model' => '目前模型不支援',
            'setup' => '請先設定並啟用夥伴',
            _ => '無法使用',
          }
        : switch (tool.approval) {
            'always' => '每次詢問',
            'ask' => tool.id == 'native:shell' ? '依模式詢問，背景指令每次詢問' : '依模式詢問',
            'none' => '不需事先詢問',
            _ => '權限未知',
          };
    return ListTile(
      leading: Icon(
        tool.available ? Icons.check_circle_outline : Icons.block,
        color: tool.available ? scheme.primary : scheme.outline,
      ),
      title: Text(tool.name),
      subtitle: Text(
        '$source · ${tool.capability}\n${tool.available ? '可用' : '不可用'} · $detail${tool.scheduled ? ' · 可供排程使用' : ''}',
      ),
      trailing: Text(risk, style: TextStyle(color: tool.risk == 'high' ? scheme.error : scheme.onSurfaceVariant)),
    );
  }
}
