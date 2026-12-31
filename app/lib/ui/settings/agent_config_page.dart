import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../app_state.dart';
import '../../data/agent_admin.dart';
import '../../data/models.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/error_text.dart';
import '../common/widgets.dart';

/// In-app Agent Configurer inspired by spacering-net/codeg:
/// - General / Launch / Env editing (~/.codeaw/config.yaml)
/// - Quick structured defaults (Codex config.toml / Claude settings.json)
/// - Direct native config file editing (~/.codex/config.toml, ~/.claude/settings.json, AGENTS.md, etc.)
class AgentConfigPage extends StatefulWidget {
  const AgentConfigPage({super.key, required this.agentId, this.initialFileId});
  final String agentId;
  final String? initialFileId;

  @override
  State<AgentConfigPage> createState() => _AgentConfigPageState();
}

class _AgentConfigPageState extends State<AgentConfigPage> {
  AgentAdminApi? _api;
  ConfiguredAgent? _agent;
  List<NativeConfigFile> _files = const [];
  bool _loading = true;
  String? _error;

  bool get _isBridge => widget.agentId == 'bridge';

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final client = AppScope.of(context).client;
    if (client != null && !identical(_api?.client, client)) {
      _api = AgentAdminApi(client);
      unawaited(_load());
    }
  }

  Future<void> _load() async {
    final api = _api;
    if (api == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      if (_isBridge) {
        final files = await api.listConfigFiles('bridge');
        if (!mounted) return;
        setState(() {
          _agent = null;
          _files = files;
          _loading = false;
        });
      } else {
        final snap = await api.list();
        final found = snap.agents.where((a) => a.id == widget.agentId).firstOrNull;
        final files = found?.configFiles ?? await api.listConfigFiles(widget.agentId);
        if (!mounted) return;
        setState(() {
          _agent = found;
          _files = files;
          _loading = false;
        });
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = errorText('$e');
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = _api;
    if (api == null) {
      return Scaffold(
        appBar: AppBar(title: Text(_isBridge ? 'Bridge 設定檔' : widget.agentId)),
        body: const Center(child: Text('尚未連線到電腦')),
      );
    }
    if (_loading) {
      return Scaffold(
        appBar: AppBar(title: Text(_isBridge ? 'Bridge 設定檔' : widget.agentId)),
        body: const Center(child: CircularProgressIndicator()),
      );
    }
    if (_error != null) {
      return Scaffold(
        appBar: AppBar(title: Text(_isBridge ? 'Bridge 設定檔' : widget.agentId)),
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(_error!, textAlign: TextAlign.center),
                const SizedBox(height: 12),
                FilledButton(onPressed: _load, child: const Text('重試')),
              ],
            ),
          ),
        ),
      );
    }

    if (_isBridge) {
      return Scaffold(
        appBar: AppBar(title: const Text('Bridge 設定檔（config.yaml）')),
        body: _NativeFilesTab(
          api: api,
          agentId: 'bridge',
          files: _files,
          initialFileId: widget.initialFileId ?? 'config.yaml',
          onChanged: _load,
        ),
      );
    }

    final agent = _agent;
    final structuredFile =
        _files.where((f) => f.structuredKind != null).firstOrNull;
    final tabs = <({String label, Widget child})>[
      if (agent != null)
        (
          label: '啟動與環境',
          child: _GeneralTab(
            api: api,
            agent: agent,
            onSaved: _load,
            onRemoved: () {
              if (mounted) Navigator.of(context).pop(true);
            },
          ),
        ),
      if (structuredFile != null)
        (
          label: '快速設定',
          child: _StructuredDefaultsTab(
            api: api,
            agentId: widget.agentId,
            file: structuredFile,
          ),
        ),
      if (_files.isNotEmpty)
        (
          label: '原生設定檔',
          child: _NativeFilesTab(
            api: api,
            agentId: widget.agentId,
            files: _files,
            initialFileId: widget.initialFileId,
            onChanged: _load,
          ),
        ),
    ];

    final initialTab = widget.initialFileId != null && _files.isNotEmpty
        ? tabs.length - 1
        : 0;

    return DefaultTabController(
      length: tabs.length.clamp(1, 4),
      initialIndex: initialTab.clamp(0, (tabs.length - 1).clamp(0, 3)),
      child: Scaffold(
        appBar: AppBar(
          title: Row(
            children: [
              AgentAvatar(
                agentId: widget.agentId,
                label: agent?.name ?? widget.agentId,
                size: 28,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  agent?.name ?? widget.agentId,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          actions: [
            if (agent != null && agent.enabled)
              IconButton(
                tooltip: '重新啟動此 Agent',
                icon: const Icon(Icons.restart_alt_rounded),
                onPressed: () async {
                  final messenger = ScaffoldMessenger.of(context);
                  try {
                    await api.restartAgent(agent.id);
                    messenger.showSnackBar(
                      SnackBar(content: Text('已重新啟動 ${agent.name}')),
                    );
                    await _load();
                  } catch (e) {
                    messenger.showSnackBar(
                      SnackBar(content: Text(errorText('$e'))),
                    );
                  }
                },
              ),
          ],
          bottom: tabs.length > 1
              ? TabBar(
                  isScrollable: true,
                  tabAlignment: TabAlignment.start,
                  tabs: [for (final t in tabs) Tab(text: t.label)],
                )
              : null,
        ),
        body: tabs.isEmpty
            ? const Center(child: Text('找不到此 Agent 的可編輯設定'))
            : tabs.length == 1
            ? tabs.first.child
            : TabBarView(children: [for (final t in tabs) t.child]),
      ),
    );
  }
}

class _GeneralTab extends StatefulWidget {
  const _GeneralTab({
    required this.api,
    required this.agent,
    required this.onSaved,
    required this.onRemoved,
  });

  final AgentAdminApi api;
  final ConfiguredAgent agent;
  final VoidCallback onSaved;
  final VoidCallback onRemoved;

  @override
  State<_GeneralTab> createState() => _GeneralTabState();
}

class _GeneralTabState extends State<_GeneralTab> {
  late final TextEditingController _name;
  late final TextEditingController _command;
  late final TextEditingController _args;
  late final TextEditingController _cwd;
  late final TextEditingController _env;
  late bool _enabled;
  late bool _mcp;
  late String _transport;
  String? _autoAccept;
  bool _revealEnv = false;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    final a = widget.agent;
    _name = TextEditingController(text: a.name);
    _command = TextEditingController(text: a.command);
    _args = TextEditingController(text: a.args.join('\n'));
    _cwd = TextEditingController(text: a.cwd ?? '');
    _env = TextEditingController(
      text: [
        for (final e in a.env.entries) '${e.key}=${e.value}',
      ].join('\n'),
    );
    _enabled = a.enabled;
    _mcp = a.mcp;
    _transport = a.transport == 'agy' ? 'agy' : 'acp';
    _autoAccept = a.autoAccept;
  }

  @override
  void dispose() {
    _name.dispose();
    _command.dispose();
    _args.dispose();
    _cwd.dispose();
    _env.dispose();
    super.dispose();
  }

  Map<String, String> _parseEnv() {
    final map = <String, String>{};
    for (final raw in _env.text.split('\n')) {
      final line = raw.trim();
      if (line.isEmpty || line.startsWith('#')) continue;
      final idx = line.indexOf('=');
      if (idx <= 0) {
        throw FormatException('環境變數格式錯誤（請使用 KEY=VALUE）：$line');
      }
      final key = line.substring(0, idx).trim();
      final val = line.substring(idx + 1);
      map[key] = val;
    }
    return map;
  }

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final env = _parseEnv();
      final args = _args.text
          .split('\n')
          .map((e) => e.trim())
          .where((e) => e.isNotEmpty)
          .toList();
      await widget.api.upsertAgent({
        'id': widget.agent.id,
        'name': _name.text.trim(),
        'command': _command.text.trim(),
        'args': args,
        'env': env,
        if (_cwd.text.trim().isNotEmpty) 'cwd': _cwd.text.trim(),
        'enabled': _enabled,
        'transport': _transport,
        'mcp': _mcp,
        'autoAccept': _autoAccept,
      });
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('已儲存並套用 Agent 設定')),
      );
      widget.onSaved();
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = errorText('$e'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _delete() async {
    bool uninstall = widget.agent.isManaged;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) => AlertDialog(
          title: Text('移除 ${widget.agent.name}？'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('會從 ~/.codeaw/config.yaml 移除「${widget.agent.id}」，不影響既有的對話紀錄與 Agent 原生設定檔。'),
              if (widget.agent.isManaged) ...[
                const SizedBox(height: 12),
                CheckboxListTile(
                  contentPadding: EdgeInsets.zero,
                  value: uninstall,
                  onChanged: (v) => setLocal(() => uninstall = v ?? false),
                  title: const Text('同時刪除 Codeaw 管理的安裝目錄'),
                  subtitle: Text(
                    '版本 ${widget.agent.managedVersion ?? ''}',
                    style: const TextStyle(fontSize: 12),
                  ),
                ),
              ],
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('確定移除'),
            ),
          ],
        ),
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _busy = true);
    try {
      await widget.api.removeAgent(
        widget.agent.id,
        uninstallManaged: uninstall,
      );
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('已移除 ${widget.agent.name}')),
      );
      widget.onRemoved();
    } catch (e) {
      if (mounted) setState(() => _error = errorText('$e'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final a = widget.agent;
    return ContentScrollFrame(
      builder: (context, padding) => ListView(
        padding: padding.add(const EdgeInsets.fromLTRB(4, 12, 4, 32)),
        children: [
          Card.outlined(
            child: Column(
              children: [
                SwitchListTile(
                  title: const Text('啟用此 Agent'),
                  subtitle: Text(
                    a.isManaged
                        ? 'Codeaw 管理安裝 · ${a.managedRegistryId} ${a.managedVersion ?? ''}'
                        : '本機命令 · 狀態：${a.status}',
                  ),
                  value: _enabled,
                  onChanged: _busy ? null : (v) => setState(() => _enabled = v),
                ),
                const Divider(height: 1),
                SwitchListTile(
                  title: const Text('提供 Codeaw Bridge MCP 工具'),
                  subtitle: const Text('允許此 Agent 使用 show_files、ask_user、跨對話協作等工具'),
                  value: _mcp,
                  onChanged: _busy ? null : (v) => setState(() => _mcp = v),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),
          TextField(
            controller: _name,
            decoration: const InputDecoration(
              labelText: '顯示名稱',
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _command,
            style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
            decoration: const InputDecoration(
              labelText: '啟動指令 (command)',
              hintText: 'codex-acp 或完整執行檔路徑',
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _args,
            minLines: 1,
            maxLines: 5,
            style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
            decoration: const InputDecoration(
              labelText: '命令參數 (args，每行一個參數)',
              hintText: '例如：\nacp',
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _cwd,
            style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
            decoration: const InputDecoration(
              labelText: 'Agent 程式工作目錄（選填）',
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: DropdownButtonFormField<String>(
                  initialValue: _transport,
                  decoration: const InputDecoration(
                    labelText: '通訊協定 (transport)',
                    border: OutlineInputBorder(),
                  ),
                  items: const [
                    DropdownMenuItem(value: 'acp', child: Text('ACP (標準)')),
                    DropdownMenuItem(value: 'agy', child: Text('AGY (NDJSON)')),
                  ],
                  onChanged: _busy
                      ? null
                      : (v) => setState(() => _transport = v ?? 'acp'),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: DropdownButtonFormField<String?>(
                  initialValue: _autoAccept,
                  decoration: const InputDecoration(
                    labelText: '自動接受覆寫',
                    border: OutlineInputBorder(),
                  ),
                  items: [
                    const DropdownMenuItem<String?>(
                      value: null,
                      child: Text('跟隨全域預設'),
                    ),
                    for (final m in AutoAcceptMode.values)
                      DropdownMenuItem<String?>(
                        value: m.id,
                        child: Text(m.label),
                      ),
                  ],
                  onChanged: _busy
                      ? null
                      : (v) => setState(() => _autoAccept = v),
                ),
              ),
            ],
          ),
          const SizedBox(height: 18),
          Row(
            children: [
              Text(
                '啟動環境變數 (env)',
                style: Theme.of(context).textTheme.titleSmall,
              ),
              const Spacer(),
              TextButton.icon(
                onPressed: () => setState(() => _revealEnv = !_revealEnv),
                icon: Icon(
                  _revealEnv
                      ? Icons.visibility_off_outlined
                      : Icons.visibility_outlined,
                  size: 18,
                ),
                label: Text(_revealEnv ? '隱藏內容' : '顯示內容'),
              ),
            ],
          ),
          const SizedBox(height: 4),
          if (!_revealEnv && _env.text.trim().isNotEmpty)
            Card.outlined(
              child: ListTile(
                leading: const Icon(Icons.lock_outline_rounded),
                title: Text('已設定 ${a.env.length} 個環境變數'),
                subtitle: const Text('可能含有 API 金鑰或自訂設定目錄（如 CODEX_HOME、CLAUDE_CONFIG_DIR），點右上角顯示以編輯。'),
              ),
            )
          else
            TextField(
              controller: _env,
              minLines: 3,
              maxLines: 10,
              style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
              decoration: const InputDecoration(
                hintText: 'CODEX_HOME=/path/to/.codex\nANTHROPIC_BASE_URL=https://...',
                border: OutlineInputBorder(),
              ),
            ),
          if (_error != null) ...[
            const SizedBox(height: 12),
            Text(_error!, style: TextStyle(color: scheme.error)),
          ],
          const SizedBox(height: 20),
          Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  onPressed: _busy ? null : _save,
                  icon: _busy
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.save_rounded),
                  label: const Text('儲存並立即套用'),
                ),
              ),
              const SizedBox(width: 12),
              OutlinedButton.icon(
                style: OutlinedButton.styleFrom(foregroundColor: scheme.error),
                onPressed: _busy ? null : _delete,
                icon: const Icon(Icons.delete_outline_rounded),
                label: const Text('移除'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _StructuredDefaultsTab extends StatefulWidget {
  const _StructuredDefaultsTab({
    required this.api,
    required this.agentId,
    required this.file,
  });

  final AgentAdminApi api;
  final String agentId;
  final NativeConfigFile file;

  @override
  State<_StructuredDefaultsTab> createState() => _StructuredDefaultsTabState();
}

class _StructuredDefaultsTabState extends State<_StructuredDefaultsTab> {
  bool _loading = true;
  bool _saving = false;
  String? _error;
  String? _revision;
  String _path = '';

  // Codex fields
  final _codexModel = TextEditingController();
  final _codexProvider = TextEditingController();
  String _codexEffort = '';
  String _codexApproval = '';
  String _codexSandbox = '';
  bool _codexNetwork = false;

  // Claude fields
  final _claudeModel = TextEditingController();
  final _claudeBaseUrl = TextEditingController();
  final _claudeToken = TextEditingController();
  final _claudeAnthropicModel = TextEditingController();
  final _claudeSonnet = TextEditingController();
  final _claudeOpus = TextEditingController();
  final _claudeHaiku = TextEditingController();
  bool _showToken = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    for (final c in [
      _codexModel,
      _codexProvider,
      _claudeModel,
      _claudeBaseUrl,
      _claudeToken,
      _claudeAnthropicModel,
      _claudeSonnet,
      _claudeOpus,
      _claudeHaiku,
    ]) {
      c.dispose();
    }
    super.dispose();
  }

  void _applyStructured(Map<String, dynamic> s) {
    if (widget.file.structuredKind == 'codex') {
      _codexModel.text = '${s['model'] ?? ''}';
      _codexProvider.text = '${s['model_provider'] ?? ''}';
      _codexEffort = '${s['model_reasoning_effort'] ?? ''}';
      _codexApproval = '${s['approval_policy'] ?? ''}';
      _codexSandbox = '${s['sandbox_mode'] ?? ''}';
      _codexNetwork = s['network_access'] == true;
    } else if (widget.file.structuredKind == 'claude') {
      _claudeModel.text = '${s['model'] ?? ''}';
      _claudeBaseUrl.text = '${s['ANTHROPIC_BASE_URL'] ?? ''}';
      _claudeToken.text = '${s['ANTHROPIC_AUTH_TOKEN'] ?? ''}';
      _claudeAnthropicModel.text = '${s['ANTHROPIC_MODEL'] ?? ''}';
      _claudeSonnet.text = '${s['ANTHROPIC_DEFAULT_SONNET_MODEL'] ?? ''}';
      _claudeOpus.text = '${s['ANTHROPIC_DEFAULT_OPUS_MODEL'] ?? ''}';
      _claudeHaiku.text = '${s['ANTHROPIC_DEFAULT_HAIKU_MODEL'] ?? ''}';
    }
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final doc = await widget.api.readConfigFile(widget.agentId, widget.file.id);
      if (!mounted) return;
      _revision = doc.revision;
      _path = doc.path;
      _applyStructured(doc.structured ?? const {});
      setState(() => _loading = false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = errorText('$e');
        _loading = false;
      });
    }
  }

  Future<void> _save() async {
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final patch = widget.file.structuredKind == 'codex'
          ? <String, dynamic>{
              'model': _codexModel.text.trim(),
              'model_provider': _codexProvider.text.trim(),
              'model_reasoning_effort': _codexEffort,
              'approval_policy': _codexApproval,
              'sandbox_mode': _codexSandbox,
              'network_access': _codexNetwork,
            }
          : <String, dynamic>{
              'model': _claudeModel.text.trim(),
              'ANTHROPIC_BASE_URL': _claudeBaseUrl.text.trim(),
              'ANTHROPIC_AUTH_TOKEN': _claudeToken.text.trim(),
              'ANTHROPIC_MODEL': _claudeAnthropicModel.text.trim(),
              'ANTHROPIC_DEFAULT_SONNET_MODEL': _claudeSonnet.text.trim(),
              'ANTHROPIC_DEFAULT_OPUS_MODEL': _claudeOpus.text.trim(),
              'ANTHROPIC_DEFAULT_HAIKU_MODEL': _claudeHaiku.text.trim(),
            };
      final saved = await widget.api.patchStructuredConfig(
        widget.agentId,
        widget.file.id,
        patch,
        expectedRevision: _revision,
      );
      if (!mounted) return;
      _revision = saved.revision;
      if (saved.structured != null) _applyStructured(saved.structured!);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('已更新 ${widget.file.label}（保留原註解與其他欄位）'),
          action: SnackBarAction(
            label: '重啟 Agent',
            onPressed: () => unawaited(widget.api.restartAgent(widget.agentId)),
          ),
        ),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = errorText('$e'));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    final scheme = Theme.of(context).colorScheme;
    final isCodex = widget.file.structuredKind == 'codex';
    return ContentScrollFrame(
      builder: (context, padding) => ListView(
        padding: padding.add(const EdgeInsets.fromLTRB(4, 12, 4, 32)),
        children: [
          _PathBar(path: _path),
          const SizedBox(height: 12),
          Text(
            isCodex
                ? '直接修改 ~/.codex/config.toml 常用欄位，儲存時會保留所有註解與其他區塊（如 mcp_servers、profiles）。'
                : '直接修改 ~/.claude/settings.json 的模型與端點設定，保留原本的 permissions、hooks 與其他欄位。',
            style: TextStyle(color: scheme.onSurfaceVariant, fontSize: 13),
          ),
          const SizedBox(height: 16),
          if (isCodex) ...[
            TextField(
              controller: _codexModel,
              decoration: const InputDecoration(
                labelText: '預設模型 (model)',
                hintText: '例如 gpt-5.4 或留空使用預設',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              initialValue: const ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].contains(_codexEffort)
                  ? _codexEffort
                  : '',
              decoration: const InputDecoration(
                labelText: '推理強度 (model_reasoning_effort)',
                border: OutlineInputBorder(),
              ),
              items: const [
                DropdownMenuItem(value: '', child: Text('（預設 / 不指定）')),
                DropdownMenuItem(value: 'none', child: Text('none')),
                DropdownMenuItem(value: 'minimal', child: Text('minimal')),
                DropdownMenuItem(value: 'low', child: Text('low')),
                DropdownMenuItem(value: 'medium', child: Text('medium')),
                DropdownMenuItem(value: 'high', child: Text('high')),
                DropdownMenuItem(value: 'xhigh', child: Text('xhigh')),
              ],
              onChanged: (v) => setState(() => _codexEffort = v ?? ''),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _codexProvider,
              decoration: const InputDecoration(
                labelText: '模型提供者 (model_provider)',
                hintText: '例如 openai 或 config.toml 中自訂的 provider 名稱',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              initialValue: const ['', 'untrusted', 'on-failure', 'on-request', 'never'].contains(_codexApproval)
                  ? _codexApproval
                  : '',
              decoration: const InputDecoration(
                labelText: '批准策略 (approval_policy)',
                border: OutlineInputBorder(),
              ),
              items: const [
                DropdownMenuItem(value: '', child: Text('（預設 / 不指定）')),
                DropdownMenuItem(value: 'untrusted', child: Text('untrusted')),
                DropdownMenuItem(value: 'on-failure', child: Text('on-failure')),
                DropdownMenuItem(value: 'on-request', child: Text('on-request')),
                DropdownMenuItem(value: 'never', child: Text('never')),
              ],
              onChanged: (v) => setState(() => _codexApproval = v ?? ''),
            ),
            const SizedBox(height: 12),
            DropdownButtonFormField<String>(
              initialValue: const ['', 'read-only', 'workspace-write', 'danger-full-access'].contains(_codexSandbox)
                  ? _codexSandbox
                  : '',
              decoration: const InputDecoration(
                labelText: '沙箱模式 (sandbox_mode)',
                border: OutlineInputBorder(),
              ),
              items: const [
                DropdownMenuItem(value: '', child: Text('（預設 / 不指定）')),
                DropdownMenuItem(value: 'read-only', child: Text('read-only')),
                DropdownMenuItem(value: 'workspace-write', child: Text('workspace-write')),
                DropdownMenuItem(value: 'danger-full-access', child: Text('danger-full-access')),
              ],
              onChanged: (v) => setState(() => _codexSandbox = v ?? ''),
            ),
            const SizedBox(height: 8),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('工作區沙箱允許網路連線'),
              subtitle: const Text('[sandbox_workspace_write].network_access'),
              value: _codexNetwork,
              onChanged: (v) => setState(() => _codexNetwork = v),
            ),
          ] else ...[
            TextField(
              controller: _claudeModel,
              decoration: const InputDecoration(
                labelText: '預設模型 (model)',
                hintText: '例如 sonnet、opus 或完整模型 ID',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _claudeBaseUrl,
              decoration: const InputDecoration(
                labelText: 'ANTHROPIC_BASE_URL',
                hintText: 'https://api.anthropic.com 或自訂閘道',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _claudeToken,
              obscureText: !_showToken,
              decoration: InputDecoration(
                labelText: 'ANTHROPIC_AUTH_TOKEN',
                border: const OutlineInputBorder(),
                suffixIcon: IconButton(
                  icon: Icon(_showToken ? Icons.visibility_off : Icons.visibility),
                  onPressed: () => setState(() => _showToken = !_showToken),
                ),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _claudeAnthropicModel,
              decoration: const InputDecoration(
                labelText: 'ANTHROPIC_MODEL（主模型覆寫）',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _claudeSonnet,
              decoration: const InputDecoration(
                labelText: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _claudeOpus,
              decoration: const InputDecoration(
                labelText: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _claudeHaiku,
              decoration: const InputDecoration(
                labelText: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
                border: OutlineInputBorder(),
              ),
            ),
          ],
          if (_error != null) ...[
            const SizedBox(height: 12),
            Text(_error!, style: TextStyle(color: scheme.error)),
          ],
          const SizedBox(height: 16),
          Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  onPressed: _saving ? null : _save,
                  icon: _saving
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.save_rounded),
                  label: Text('寫入 ${widget.file.label}'),
                ),
              ),
              const SizedBox(width: 8),
              IconButton(
                tooltip: '重新讀取檔案',
                onPressed: _saving ? null : _load,
                icon: const Icon(Icons.refresh_rounded),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _NativeFilesTab extends StatefulWidget {
  const _NativeFilesTab({
    required this.api,
    required this.agentId,
    required this.files,
    this.initialFileId,
    required this.onChanged,
  });

  final AgentAdminApi api;
  final String agentId;
  final List<NativeConfigFile> files;
  final String? initialFileId;
  final VoidCallback onChanged;

  @override
  State<_NativeFilesTab> createState() => _NativeFilesTabState();
}

class _NativeFilesTabState extends State<_NativeFilesTab> {
  late String _selectedId;
  NativeConfigFile? _doc;
  final _editor = TextEditingController();
  String _savedText = '';
  bool _loading = true;
  bool _saving = false;
  bool _revealedSensitive = false;
  String? _error;

  bool get _dirty => _editor.text != _savedText;

  @override
  void initState() {
    super.initState();
    _selectedId = widget.initialFileId != null &&
            widget.files.any((f) => f.id == widget.initialFileId)
        ? widget.initialFileId!
        : widget.files.first.id;
    _editor.addListener(() {
      if (mounted) setState(() {});
    });
    unawaited(_loadFile(_selectedId));
  }

  @override
  void dispose() {
    _editor.dispose();
    super.dispose();
  }

  Future<void> _loadFile(String fileId) async {
    setState(() {
      _selectedId = fileId;
      _loading = true;
      _error = null;
      _revealedSensitive = false;
    });
    try {
      final doc = await widget.api.readConfigFile(widget.agentId, fileId);
      if (!mounted) return;
      _doc = doc;
      _savedText = doc.content ?? '';
      _editor.text = _savedText;
      setState(() => _loading = false);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = errorText('$e');
        _loading = false;
      });
    }
  }

  void _formatJson() {
    try {
      final decoded = jsonDecode(_editor.text);
      _editor.text = '${const JsonEncoder.withIndent('  ').convert(decoded)}\n';
      setState(() => _error = null);
    } catch (e) {
      setState(() => _error = 'JSON 格式錯誤：$e');
    }
  }

  Future<void> _save() async {
    final doc = _doc;
    if (doc == null) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final saved = await widget.api.writeConfigFile(
        widget.agentId,
        doc.id,
        _editor.text,
        expectedRevision: doc.revision,
      );
      if (!mounted) return;
      _savedText = _editor.text;
      _doc = NativeConfigFile(
        id: doc.id,
        label: doc.label,
        description: doc.description,
        path: saved.path,
        exists: true,
        format: doc.format,
        category: doc.category,
        sensitive: doc.sensitive,
        structuredKind: doc.structuredKind,
        content: _savedText,
        revision: saved.revision,
        structured: saved.structured,
      );
      setState(() {});
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('已寫入 ${doc.label}'),
          action: widget.agentId != 'bridge'
              ? SnackBarAction(
                  label: '重啟 Agent',
                  onPressed: () =>
                      unawaited(widget.api.restartAgent(widget.agentId)),
                )
              : null,
        ),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = errorText('$e'));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final doc = _doc;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (widget.files.length > 1)
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 4),
            child: Row(
              children: [
                for (final f in widget.files)
                  Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: ChoiceChip(
                      avatar: Icon(
                        f.sensitive
                            ? Icons.key_outlined
                            : f.category == 'instructions'
                            ? Icons.description_outlined
                            : Icons.tune_rounded,
                        size: 16,
                      ),
                      label: Text(f.label),
                      selected: f.id == _selectedId,
                      onSelected: _saving ? null : (_) => _loadFile(f.id),
                    ),
                  ),
              ],
            ),
          ),
        Expanded(
          child: _loading
              ? const Center(child: CircularProgressIndicator())
              : doc == null
              ? Center(child: Text(_error ?? '無法讀取設定檔'))
              : Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _PathBar(
                        path: doc.path,
                        badge: !doc.exists ? '尚未建立（儲存後自動建立）' : doc.format.toUpperCase(),
                      ),
                      if (doc.description.isNotEmpty) ...[
                        const SizedBox(height: 6),
                        Text(
                          doc.description,
                          style: TextStyle(
                            fontSize: 12.5,
                            color: scheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                      const SizedBox(height: 10),
                      if (doc.sensitive && !_revealedSensitive)
                        Expanded(
                          child: Center(
                            child: Card.outlined(
                              child: Padding(
                                padding: const EdgeInsets.all(20),
                                child: Column(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(
                                      Icons.shield_outlined,
                                      size: 36,
                                      color: scheme.primary,
                                    ),
                                    const SizedBox(height: 10),
                                    Text(
                                      '${doc.label} 可能包含 API 金鑰或驗證憑證',
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                    const SizedBox(height: 6),
                                    Text(
                                      '為避免誤觸或旁人窺視，預設隱藏檔案內容。',
                                      style: TextStyle(
                                        fontSize: 13,
                                        color: scheme.onSurfaceVariant,
                                      ),
                                    ),
                                    const SizedBox(height: 14),
                                    FilledButton.tonalIcon(
                                      onPressed: () => setState(
                                        () => _revealedSensitive = true,
                                      ),
                                      icon: const Icon(Icons.visibility_outlined),
                                      label: const Text('顯示並編輯'),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        )
                      else ...[
                        Expanded(
                          child: TextField(
                            controller: _editor,
                            expands: true,
                            maxLines: null,
                            minLines: null,
                            textAlignVertical: TextAlignVertical.top,
                            autocorrect: false,
                            enableSuggestions: false,
                            style: const TextStyle(
                              fontFamily: 'JetBrainsMono',
                              fontSize: 13,
                              height: 1.45,
                            ),
                            decoration: InputDecoration(
                              filled: true,
                              fillColor: scheme.surfaceContainerLow,
                              hintText: switch (doc.format) {
                                'toml' =>
                                  'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\n',
                                'json' => '{\n  \n}\n',
                                'yaml' => '# YAML configuration\n',
                                _ => '# 在此輸入設定內容…',
                              },
                              border: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(
                                  CodeawRadii.md,
                                ),
                              ),
                            ),
                          ),
                        ),
                        if (_error != null) ...[
                          const SizedBox(height: 8),
                          Text(
                            _error!,
                            style: TextStyle(
                              color: scheme.error,
                              fontSize: 12.5,
                            ),
                          ),
                        ],
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            if (doc.format == 'json')
                              OutlinedButton.icon(
                                onPressed: _saving ? null : _formatJson,
                                icon: const Icon(
                                  Icons.auto_fix_high_rounded,
                                  size: 16,
                                ),
                                label: const Text('格式化'),
                              ),
                            if (doc.format == 'json') const SizedBox(width: 8),
                            if (_dirty)
                              TextButton(
                                onPressed: _saving
                                    ? null
                                    : () {
                                        _editor.text = _savedText;
                                        setState(() => _error = null);
                                      },
                                child: const Text('還原'),
                              ),
                            const Spacer(),
                            IconButton(
                              tooltip: '從磁碟重新讀取',
                              onPressed: _saving
                                  ? null
                                  : () => _loadFile(doc.id),
                              icon: const Icon(Icons.refresh_rounded),
                            ),
                            const SizedBox(width: 4),
                            FilledButton.icon(
                              onPressed: _saving || (!_dirty && doc.exists)
                                  ? null
                                  : _save,
                              icon: _saving
                                  ? const SizedBox(
                                      width: 16,
                                      height: 16,
                                      child: CircularProgressIndicator(
                                        strokeWidth: 2,
                                      ),
                                    )
                                  : const Icon(Icons.save_rounded, size: 18),
                              label: const Text('儲存'),
                            ),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
        ),
      ],
    );
  }
}

class _PathBar extends StatelessWidget {
  const _PathBar({required this.path, this.badge});
  final String path;
  final String? badge;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: scheme.surfaceContainer,
        borderRadius: BorderRadius.circular(CodeawRadii.sm),
        border: Border.all(color: scheme.outlineVariant.withValues(alpha: .6)),
      ),
      child: Row(
        children: [
          Icon(Icons.folder_outlined, size: 16, color: scheme.outline),
          const SizedBox(width: 8),
          Expanded(
            child: SelectableText(
              path,
              style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 12),
            ),
          ),
          if (badge != null) ...[
            const SizedBox(width: 8),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: scheme.secondaryContainer,
                borderRadius: BorderRadius.circular(6),
              ),
              child: Text(
                badge!,
                style: TextStyle(
                  fontSize: 11,
                  color: scheme.onSecondaryContainer,
                ),
              ),
            ),
          ],
          IconButton(
            visualDensity: VisualDensity.compact,
            tooltip: '複製路徑',
            icon: const Icon(Icons.copy_rounded, size: 16),
            onPressed: () async {
              final messenger = ScaffoldMessenger.of(context);
              await Clipboard.setData(ClipboardData(text: path));
              messenger.showSnackBar(
                const SnackBar(
                  content: Text('已複製設定檔路徑'),
                  duration: Duration(seconds: 1),
                ),
              );
            },
          ),
        ],
      ),
    );
  }
}
