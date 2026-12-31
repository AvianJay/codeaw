import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/agent_admin.dart';
import '../common/adaptive.dart';
import '../common/error_text.dart';
import '../common/widgets.dart';

/// In-app Agent Manager & Installer (ACP Registry + local CLI detection + custom npm packages).
class AgentsPage extends StatefulWidget {
  const AgentsPage({super.key, this.initialTab});
  final String? initialTab;

  @override
  State<AgentsPage> createState() => _AgentsPageState();
}

class _AgentsPageState extends State<AgentsPage> {
  AgentAdminApi? _api;
  AgentManageSnapshot? _snapshot;
  List<CatalogAgent>? _catalog;
  AgentInstallStatus? _installStatus;
  bool _loading = true;
  bool _catalogLoading = false;
  bool _busy = false;
  String? _error;
  String? _catalogError;
  String _search = '';
  String _filter = 'all'; // all | supported | configured
  Timer? _poll;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final client = AppScope.of(context).client;
    if (client != null && !identical(_api?.client, client)) {
      _api = AgentAdminApi(client);
      unawaited(_refreshAll());
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    super.dispose();
  }

  Future<void> _refreshAll({bool refreshCatalog = false}) async {
    await Future.wait([
      _loadConfigured(),
      _loadCatalog(refresh: refreshCatalog),
    ]);
  }

  Future<void> _loadConfigured() async {
    final api = _api;
    if (api == null) return;
    if (_snapshot == null) setState(() => _loading = true);
    try {
      final snap = await api.list();
      if (!mounted) return;
      setState(() {
        _snapshot = snap;
        _installStatus = snap.installer;
        _error = null;
        _loading = false;
      });
      if (snap.installer.installing) _startPolling();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = errorText('$e');
        _loading = false;
      });
    }
  }

  Future<void> _loadCatalog({bool refresh = false}) async {
    final api = _api;
    if (api == null) return;
    setState(() {
      _catalogLoading = true;
      _catalogError = null;
    });
    try {
      final res = await api.catalog(refresh: refresh);
      if (!mounted) return;
      setState(() {
        _catalog = res.agents;
        _catalogLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _catalogError = errorText('$e');
        _catalogLoading = false;
      });
    }
  }

  void _startPolling() {
    _poll?.cancel();
    _poll = Timer.periodic(const Duration(milliseconds: 900), (_) async {
      final api = _api;
      if (api == null || !mounted) return;
      try {
        final st = await api.installStatus();
        if (!mounted) return;
        setState(() => _installStatus = st);
        if (!st.installing) {
          _poll?.cancel();
          await _refreshAll();
        }
      } catch (_) {}
    });
  }

  Future<void> _detectLocal() async {
    final api = _api;
    if (api == null || _busy) return;
    setState(() => _busy = true);
    try {
      final res = await api.detectLocal();
      final added = (res['added'] as List?) ?? const [];
      final detected = (res['detected'] as List?) ?? const [];
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            added.isNotEmpty
                ? '已偵測並新增 ${added.length} 個本機 Agent（共偵測到 ${detected.length} 個）'
                : '共偵測到 ${detected.length} 個本機 Agent，皆已在設定中',
          ),
        ),
      );
      await _loadConfigured();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _installRegistry(CatalogAgent agent) async {
    final api = _api;
    if (api == null) return;
    try {
      final st = await api.install(agent.id);
      if (!mounted) return;
      setState(() => _installStatus = st);
      if (st.installing) _startPolling();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    }
  }

  Future<void> _toggleEnabled(ConfiguredAgent agent, bool enabled) async {
    final api = _api;
    if (api == null || _busy) return;
    setState(() => _busy = true);
    try {
      final next = await api.upsertAgent({
        'id': agent.id,
        'name': agent.name,
        'command': agent.command,
        'args': agent.args,
        'env': agent.env,
        if (agent.cwd != null) 'cwd': agent.cwd,
        'enabled': enabled,
        'transport': agent.transport == 'agy' ? 'agy' : 'acp',
        'mcp': agent.mcp,
        'autoAccept': agent.autoAccept,
      });
      if (!mounted) return;
      setState(() => _snapshot = next);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _addCustomAgent() async {
    final api = _api;
    if (api == null) return;
    final idCtrl = TextEditingController();
    final nameCtrl = TextEditingController();
    final cmdCtrl = TextEditingController();
    final argsCtrl = TextEditingController();
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('新增自訂 Agent'),
        content: SingleChildScrollView(
          child: SizedBox(
            width: 420,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: idCtrl,
                  decoration: const InputDecoration(
                    labelText: 'Agent ID（小寫英數字）',
                    hintText: '例如 my-agent',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: nameCtrl,
                  decoration: const InputDecoration(
                    labelText: '顯示名稱',
                    hintText: '例如 My ACP Agent',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: cmdCtrl,
                  style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '指令 / 執行檔路徑',
                    hintText: '例如 opencode 或 /path/to/agent',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: argsCtrl,
                  minLines: 1,
                  maxLines: 4,
                  style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '參數（每行一個，選填）',
                    hintText: 'acp',
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () {
              if (idCtrl.text.trim().isEmpty ||
                  nameCtrl.text.trim().isEmpty ||
                  cmdCtrl.text.trim().isEmpty) {
                return;
              }
              Navigator.pop(ctx, {
                'id': idCtrl.text.trim().toLowerCase(),
                'name': nameCtrl.text.trim(),
                'command': cmdCtrl.text.trim(),
                'args': argsCtrl.text
                    .split('\n')
                    .map((e) => e.trim())
                    .where((e) => e.isNotEmpty)
                    .toList(),
                'env': const <String, String>{},
                'enabled': true,
              });
            },
            child: const Text('新增'),
          ),
        ],
      ),
    );
    for (final c in [idCtrl, nameCtrl, cmdCtrl, argsCtrl]) {
      c.dispose();
    }
    if (result == null || !mounted) return;
    try {
      final next = await api.upsertAgent(result);
      if (!mounted) return;
      setState(() => _snapshot = next);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('已新增 ${result['name']}')),
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    }
  }

  Future<void> _installCustomNpmDialog() async {
    final api = _api;
    if (api == null) return;
    final idCtrl = TextEditingController();
    final nameCtrl = TextEditingController();
    final pkgCtrl = TextEditingController();
    final argsCtrl = TextEditingController();
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('安裝自訂 npm ACP 套件'),
        content: SingleChildScrollView(
          child: SizedBox(
            width: 420,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '會隔離安裝在 ~/.codeaw/agents/<id>（不影響系統全域 npm），適用桌面與 Termux。',
                  style: TextStyle(fontSize: 12.5),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: idCtrl,
                  decoration: const InputDecoration(
                    labelText: 'Agent ID',
                    hintText: '例如 gemini 或 pi',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: nameCtrl,
                  decoration: const InputDecoration(
                    labelText: '顯示名稱',
                    hintText: '例如 Gemini CLI',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: pkgCtrl,
                  style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: 'npm 套件名稱',
                    hintText: '例如 @google/gemini-cli@latest',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: argsCtrl,
                  minLines: 1,
                  maxLines: 3,
                  style: const TextStyle(fontFamily: 'JetBrainsMono', fontSize: 13),
                  decoration: const InputDecoration(
                    labelText: '啟動參數（每行一個，選填）',
                    hintText: '--experimental-acp',
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () {
              if (idCtrl.text.trim().isEmpty ||
                  nameCtrl.text.trim().isEmpty ||
                  pkgCtrl.text.trim().isEmpty) {
                return;
              }
              Navigator.pop(ctx, {
                'id': idCtrl.text.trim().toLowerCase(),
                'name': nameCtrl.text.trim(),
                'package': pkgCtrl.text.trim(),
                'args': argsCtrl.text
                    .split('\n')
                    .map((e) => e.trim())
                    .where((e) => e.isNotEmpty)
                    .toList(),
              });
            },
            child: const Text('開始安裝'),
          ),
        ],
      ),
    );
    for (final c in [idCtrl, nameCtrl, pkgCtrl, argsCtrl]) {
      c.dispose();
    }
    if (result == null || !mounted) return;
    try {
      final st = await api.installCustomNpm(
        id: result['id'] as String,
        name: result['name'] as String,
        packageSpec: result['package'] as String,
        args: (result['args'] as List).cast<String>(),
      );
      if (!mounted) return;
      setState(() => _installStatus = st);
      if (st.installing) _startPolling();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(errorText('$e'))),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = _api;
    if (api == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('Agent 管理與安裝')),
        body: const Center(child: Text('尚未連線到電腦')),
      );
    }
    final initialIndex = widget.initialTab == 'install' ? 1 : 0;
    return DefaultTabController(
      length: 2,
      initialIndex: initialIndex,
      child: Scaffold(
        appBar: AppBar(
          title: const Text('Agent 管理與安裝'),
          actions: [
            IconButton(
              tooltip: '編輯 ~/.codeaw/config.yaml',
              icon: const Icon(Icons.edit_document),
              onPressed: () => context.push('/agents/config?id=bridge'),
            ),
            IconButton(
              tooltip: '重新整理',
              icon: const Icon(Icons.refresh_rounded),
              onPressed: () => _refreshAll(refreshCatalog: true),
            ),
          ],
          bottom: const TabBar(
            tabs: [
              Tab(text: '已設定與設定檔'),
              Tab(text: '安裝 Agent'),
            ],
          ),
        ),
        body: Column(
          children: [
            if (_installStatus case final st? when st.state != 'idle')
              _InstallBanner(status: st),
            Expanded(
              child: TabBarView(
                children: [
                  _buildConfiguredTab(context),
                  _buildInstallerTab(context),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildConfiguredTab(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error != null) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(_error!, textAlign: TextAlign.center),
            const SizedBox(height: 12),
            FilledButton(onPressed: _loadConfigured, child: const Text('重試')),
          ],
        ),
      );
    }
    final snap = _snapshot!;
    return ContentScrollFrame(
      builder: (context, padding) => RefreshIndicator(
        onRefresh: _loadConfigured,
        child: ListView(
          padding: padding.add(const EdgeInsets.fromLTRB(4, 10, 4, 32)),
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                FilledButton.tonalIcon(
                  onPressed: _busy ? null : _detectLocal,
                  icon: const Icon(Icons.radar_rounded, size: 18),
                  label: const Text('偵測本機 Agent'),
                ),
                OutlinedButton.icon(
                  onPressed: _busy ? null : _addCustomAgent,
                  icon: const Icon(Icons.add_rounded, size: 18),
                  label: const Text('新增自訂'),
                ),
                OutlinedButton.icon(
                  onPressed: () => context.push('/agents/config?id=bridge'),
                  icon: const Icon(Icons.code_rounded, size: 18),
                  label: const Text('config.yaml'),
                ),
              ],
            ),
            const SizedBox(height: 12),
            if (snap.agents.isEmpty)
              Card.outlined(
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: Column(
                    children: [
                      Icon(Icons.smart_toy_outlined, size: 40, color: scheme.outline),
                      const SizedBox(height: 10),
                      const Text(
                        '尚未設定任何外部 Agent',
                        style: TextStyle(fontWeight: FontWeight.w600),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        snap.platform.termux
                            ? '可切換到「安裝 Agent」透過 npm 安裝 Claude Code / Gemini CLI / Kimi Code 等，或點「偵測本機 Agent」。'
                            : '點上方「偵測本機 Agent」或切換到「安裝 Agent」從 ACP Registry 一鍵安裝。',
                        textAlign: TextAlign.center,
                        style: TextStyle(color: scheme.onSurfaceVariant, fontSize: 13),
                      ),
                    ],
                  ),
                ),
              )
            else
              for (final a in snap.agents)
                Card.outlined(
                  margin: const EdgeInsets.only(bottom: 10),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(12),
                    onTap: () async {
                      await context.push(
                        '/agents/config?id=${Uri.encodeQueryComponent(a.id)}',
                      );
                      if (mounted) await _loadConfigured();
                    },
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            children: [
                              AgentAvatar(agentId: a.id, label: a.name, size: 34),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      '${a.name}${a.version != null ? ' ${a.version}' : ''}',
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                        fontSize: 15,
                                      ),
                                    ),
                                    Text(
                                      '${a.id} · ${a.isManaged ? 'Codeaw 安裝 (${a.managedVersion ?? ''})' : a.command}',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: scheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              Switch(
                                value: a.enabled,
                                onChanged: _busy
                                    ? null
                                    : (v) => _toggleEnabled(a, v),
                              ),
                            ],
                          ),
                          if (a.configFiles.isNotEmpty) ...[
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 6,
                              runSpacing: 6,
                              children: [
                                for (final f in a.configFiles)
                                  ActionChip(
                                    visualDensity: VisualDensity.compact,
                                    avatar: Icon(
                                      f.category == 'instructions'
                                          ? Icons.description_outlined
                                          : f.sensitive
                                          ? Icons.key_outlined
                                          : Icons.tune_rounded,
                                      size: 14,
                                    ),
                                    label: Text(
                                      f.label,
                                      style: const TextStyle(fontSize: 12),
                                    ),
                                    onPressed: () async {
                                      await context.push(
                                        '/agents/config?id=${Uri.encodeQueryComponent(a.id)}&file=${Uri.encodeQueryComponent(f.id)}',
                                      );
                                      if (mounted) await _loadConfigured();
                                    },
                                  ),
                              ],
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                ),
          ],
        ),
      ),
    );
  }

  Widget _buildInstallerTab(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final platform = _snapshot?.platform;
    final items = (_catalog ?? const <CatalogAgent>[]).where((a) {
      if (_filter == 'supported' && !a.supported) return false;
      if (_filter == 'configured' && !a.configured) return false;
      if (_search.isNotEmpty) {
        final q = _search.toLowerCase();
        return '${a.id} ${a.name} ${a.description}'.toLowerCase().contains(q);
      }
      return true;
    }).toList();

    return ContentScrollFrame(
      builder: (context, padding) => ListView(
        padding: padding.add(const EdgeInsets.fromLTRB(4, 10, 4, 32)),
        children: [
          if (platform != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                platform.termux
                    ? 'Termux 目標：${platform.target} · 自動選用 npm / uv 發行版（${platform.npmAvailable ? 'npm 可用' : '缺少 npm'}）'
                    : '目標平台：${platform.target} · ${platform.npmAvailable ? 'npm ✓' : 'npm ✗'} · ${platform.uvAvailable ? 'uv ✓' : 'uv ✗'}',
                style: TextStyle(fontSize: 12.5, color: scheme.onSurfaceVariant),
              ),
            ),
          TextField(
            decoration: const InputDecoration(
              hintText: '搜尋 ACP Registry Agent（如 claude、codex、gemini、kimi…）',
              prefixIcon: Icon(Icons.search_rounded),
              isDense: true,
              border: OutlineInputBorder(),
            ),
            onChanged: (v) => setState(() => _search = v.trim()),
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              ChoiceChip(
                label: const Text('全部'),
                selected: _filter == 'all',
                onSelected: (_) => setState(() => _filter = 'all'),
              ),
              ChoiceChip(
                label: const Text('此平台可安裝'),
                selected: _filter == 'supported',
                onSelected: (_) => setState(() => _filter = 'supported'),
              ),
              ChoiceChip(
                label: const Text('已設定'),
                selected: _filter == 'configured',
                onSelected: (_) => setState(() => _filter = 'configured'),
              ),
              OutlinedButton.icon(
                onPressed: _installStatus?.installing == true
                    ? null
                    : _installCustomNpmDialog,
                icon: const Icon(Icons.download_for_offline_outlined, size: 17),
                label: const Text('自訂 npm 套件'),
              ),
            ],
          ),
          const SizedBox(height: 12),
          if (_catalogLoading && _catalog == null)
            const Padding(
              padding: EdgeInsets.all(32),
              child: Center(child: CircularProgressIndicator()),
            )
          else if (_catalogError != null)
            Center(
              child: Column(
                children: [
                  Text(_catalogError!, style: TextStyle(color: scheme.error)),
                  const SizedBox(height: 8),
                  FilledButton(
                    onPressed: () => _loadCatalog(refresh: true),
                    child: const Text('重新載入目錄'),
                  ),
                ],
              ),
            )
          else
            for (final a in items)
              Card.outlined(
                margin: const EdgeInsets.only(bottom: 8),
                child: ListTile(
                  leading: AgentAvatar(agentId: a.id, label: a.name, size: 34),
                  title: Text('${a.name} ${a.version}'),
                  subtitle: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (a.description.isNotEmpty)
                        Text(
                          a.description,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                        ),
                      const SizedBox(height: 4),
                      Text(
                        !a.supported
                            ? '不支援 ${a.target}'
                            : a.prerequisiteMissing != null
                            ? a.prerequisiteMissing!
                            : '${a.kind?.toUpperCase() ?? ''}${a.configured ? ' · 已設定' : ''}',
                        style: TextStyle(
                          fontSize: 12,
                          color: !a.supported || a.prerequisiteMissing != null
                              ? scheme.error
                              : scheme.primary,
                        ),
                      ),
                    ],
                  ),
                  trailing: FilledButton.tonal(
                    onPressed:
                        !a.supported ||
                            a.prerequisiteMissing != null ||
                            _installStatus?.installing == true
                        ? null
                        : () => _installRegistry(a),
                    child: Text(a.configured ? '更新' : '安裝'),
                  ),
                ),
              ),
        ],
      ),
    );
  }
}

class _InstallBanner extends StatelessWidget {
  const _InstallBanner({required this.status});
  final AgentInstallStatus status;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final bg = switch (status.state) {
      'failed' => scheme.errorContainer,
      'succeeded' => scheme.primaryContainer,
      _ => scheme.secondaryContainer,
    };
    final fg = switch (status.state) {
      'failed' => scheme.onErrorContainer,
      'succeeded' => scheme.onPrimaryContainer,
      _ => scheme.onSecondaryContainer,
    };
    return Material(
      color: bg,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
        child: Row(
          children: [
            if (status.installing)
              SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2, color: fg),
              )
            else
              Icon(
                status.state == 'failed'
                    ? Icons.error_outline_rounded
                    : Icons.check_circle_outline_rounded,
                size: 18,
                color: fg,
              ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                '${status.name ?? status.agentId ?? 'Agent'}：${status.message}',
                style: TextStyle(color: fg, fontSize: 13),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
