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
                        return ListTile(
                          leading: const Icon(Icons.auto_stories_outlined),
                          title: Text(skill.title),
                          subtitle: Text('內建技能 · ${skill.id}\n${skill.description}'),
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
            'no_isolation' => '找到執行環境，但無安全隔離，已停用腳本執行',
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
