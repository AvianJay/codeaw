import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../acp/jsonrpc.dart';
import '../../app_state.dart';
import '../../data/models.dart';
import '../../main.dart';
import '../common/adaptive.dart';
import '../common/app_theme.dart';
import '../common/widgets.dart';
import '../common/create_folder.dart';

Future<void> showNewSessionSheet(BuildContext context) {
  return showAdaptiveSheet<void>(
    context: context,
    builder: (_) => const _NewSessionSheet(),
  );
}

class _NewSessionSheet extends StatefulWidget {
  const _NewSessionSheet();

  @override
  State<_NewSessionSheet> createState() => _NewSessionSheetState();
}

class _NewSessionSheetState extends State<_NewSessionSheet> {
  String? _agentId;
  String? _cwd;
  bool _projectless = false;
  bool _orchestratorSession = false;
  List<({String path, String source})> _roots = [];
  bool _busy = false;
  String? _error;
  List<({String id, String name})> _authMethods = [];
  String? _authMethodId;

  @override
  void initState() {
    super.initState();
    final state = AppScope.read(context);
    final agents = state.client?.agents ?? const [];
    _agentId =
        agents.where((a) => a.status != 'error').firstOrNull?.id ??
        agents.firstOrNull?.id;
    _loadRoots();
  }

  Future<void> _loadRoots() async {
    final state = AppScope.read(context);
    final recent = <String>[];
    final seen = <String>{};
    for (final s in state.sessions?.sessions ?? const <SessionSummary>[]) {
      final path = normalizeBridgePath(s.cwd);
      if (!s.projectless && path.isNotEmpty && seen.add(bridgePathKey(path))) {
        recent.add(path);
      }
      if (recent.length >= 8) break;
    }
    final roots = [for (final r in recent) (path: r, source: 'recent')];
    try {
      final r =
          await state.client!.request('_codeaw/workspaces/list')
              as Map<String, dynamic>;
      for (final w in (r['roots'] as List? ?? const []).whereType<Map>()) {
        final path = normalizeBridgePath('${w['path']}');
        if ((w['source'] == 'config' || w['source'] == 'filesystem') &&
            path.isNotEmpty &&
            seen.add(bridgePathKey(path))) {
          roots.add((path: path, source: 'workspace'));
        }
      }
    } catch (_) {}
    if (!mounted) return;
    setState(() {
      _roots = roots;
      _cwd ??= roots.isEmpty ? null : roots.first.path;
    });
  }

  void _selectCwd(String path) {
    final normalized = normalizeBridgePath(path);
    final key = bridgePathKey(normalized);
    final existing = _roots.where((r) => bridgePathKey(r.path) == key).firstOrNull;
    setState(() => _cwd = existing?.path ?? normalized);
  }

  Future<void> _browse() async {
    FocusManager.instance.primaryFocus?.unfocus();
    final picked = await Navigator.of(context).push<String>(
      MaterialPageRoute(builder: (_) => FolderPickerPage(start: _cwd)),
    );
    if (mounted && picked != null) _selectCwd(picked);
  }

  Future<void> _manual() async {
    final controller = TextEditingController(text: _cwd);
    final v = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('資料夾路徑'),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: const InputDecoration(hintText: r'D:\proj\myapp'),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, controller.text.trim()),
            child: const Text('確定'),
          ),
        ],
      ),
    );
    controller.dispose();
    if (mounted && v != null && v.isNotEmpty) _selectCwd(v);
  }

  Future<void> _start() async {
    final state = AppScope.read(context);
    final client = state.client!;
    final agentId = _agentId;
    final authMethodId = _authMethodId;
    final projectless = _projectless;
    final cwd = projectless ? '' : _cwd;
    if (_busy ||
        agentId == null ||
        cwd == null ||
        (projectless && !client.supportsProjectless)) {
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (authMethodId != null) {
        await client.request('_codeaw/agents/authenticate', {
          'agentId': agentId,
          'methodId': authMethodId,
        });
        if (!mounted) return;
      }
      final resp =
          await client.request('session/new', {
                'cwd': cwd,
                'mcpServers': const [],
                '_meta': {
                  'codeaw': {
                    'agentId': agentId,
                    if (projectless) 'projectless': true,
                    if (agentId == 'companion' && _orchestratorSession)
                      'orchestratorSession': true,
                  },
                },
              })
              as Map<String, dynamic>;
      final id = resp['sessionId'] as String;
      final controller = state.hub!.adopt(id, cwd, resp);
      await state.sessions?.refresh();
      if (!mounted) return;
      final router = GoRouter.of(context);
      final wide = MediaQuery.sizeOf(context).width >= tabletBreakpoint;
      Navigator.of(context).pop();
      final route =
          '${sessionRoute(id)}&cwd=${Uri.encodeQueryComponent(controller.cwd)}';
      if (wide) {
        router.go(route);
      } else {
        router.push(route);
      }
    } on RpcError catch (e) {
      if (!mounted) return;
      setState(() {
        if (e.code == RpcError.authRequired) {
          final data = e.data;
          final meta = data is Map ? data['codeaw'] : null;
          final methods = meta is Map && meta['agentId'] == agentId
              ? meta['authMethods']
              : null;
          _authMethods = [
            if (methods is List)
              for (final method in methods.whereType<Map>())
                if (method['id'] is String &&
                    method['name'] is String &&
                    (method['type'] == null || method['type'] == 'agent'))
                  (id: method['id'] as String, name: method['name'] as String),
          ];
          if (!_authMethods.any((m) => m.id == _authMethodId)) {
            _authMethodId = _authMethods.firstOrNull?.id;
          }
          _error = meta is Map && meta['authFailed'] == true
              ? '登入未完成。請在電腦上確認登入或 API 金鑰設定後重試。'
              : _authMethods.isEmpty
              ? '此 Agent 需要登入。請在電腦上完成登入後重試。'
              : '請選擇登入方式，再開始對話。';
        } else if (authMethodId != null && e.code == RpcError.methodNotFound) {
          _error = '請先更新電腦上的 bridge，才能在這裡登入 Agent。';
        } else {
          _error = e.detail;
        }
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final agents = state.client?.agents ?? const <AgentInfo>[];
    final scheme = Theme.of(context).colorScheme;
    final label = Theme.of(
      context,
    ).textTheme.labelLarge?.copyWith(color: scheme.onSurfaceVariant);
    return SingleChildScrollView(
      child: Padding(
        padding: EdgeInsets.only(
          left: 20,
          right: 20,
          bottom: MediaQuery.viewInsetsOf(context).bottom + 20,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('新對話', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 18),
            Text('Agent', style: label),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final a in agents)
                  ChoiceChip(
                    avatar: AgentAvatar(agentId: a.id, label: a.name, size: 22),
                    showCheckmark: false,
                    label: Text(a.name),
                    selected: _agentId == a.id,
                    onSelected: _busy
                        ? null
                        : (_) => setState(() {
                            _agentId = a.id;
                            _error = null;
                            _authMethods = [];
                            _authMethodId = null;
                          }),
                  ),
              ],
            ),
            if (agents
                .where((a) => a.id == _agentId && a.status == 'error')
                .isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Text(
                  '上次啟動失敗：${agents.firstWhere((a) => a.id == _agentId).error ?? ''}',
                  maxLines: 3,
                  style: TextStyle(color: scheme.error, fontSize: 12),
                ),
              ),
            if (_agentId == 'companion' &&
                state.client?.companion?.supportsOrchestratorSession == true)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  title: const Text('以獨立 Orchestrator 工作階段開啟'),
                  subtitle: const Text('專注於工單、派工與跨 Agent 協作（獨立於日常主聊天）'),
                  value: _orchestratorSession,
                  onChanged: _busy
                      ? null
                      : (v) => setState(() => _orchestratorSession = v),
                ),
              ),
            const SizedBox(height: 22),
            SegmentedButton<bool>(
              segments: const [
                ButtonSegment(
                  value: false,
                  icon: Icon(Icons.folder_outlined),
                  label: Text('專案'),
                ),
                ButtonSegment(
                  value: true,
                  icon: Icon(Icons.chat_bubble_outline_rounded),
                  label: Text('無專案聊天'),
                ),
              ],
              selected: {_projectless},
              onSelectionChanged: _busy
                  ? null
                  : (selection) => setState(() {
                      _projectless = selection.single;
                      _error = null;
                    }),
            ),
            const SizedBox(height: 12),
            if (_projectless)
              Text(
                state.client?.supportsProjectless == true
                    ? '附件和產生的檔案會存到電腦上這個聊天專用的資料夾。'
                    : '請先更新電腦上的 bridge，才能使用無專案聊天。',
                style: TextStyle(
                  fontSize: 13,
                  height: 1.4,
                  color: state.client?.supportsProjectless == true
                      ? scheme.onSurfaceVariant
                      : scheme.error,
                ),
              ),
            if (!_projectless) ...[
              const SizedBox(height: 6),
              Text('資料夾', style: label),
              const SizedBox(height: 8),
              // Its own Material, so the tiles' ink shows on the card.
              Material(
                color: scheme.surfaceContainer,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(CodeawRadii.md),
                  side: BorderSide(
                    color: scheme.outlineVariant.withValues(alpha: .6),
                  ),
                ),
                clipBehavior: Clip.antiAlias,
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 260),
                  child: RadioGroup<String>(
                    groupValue: _cwd,
                    onChanged: (v) => setState(() => _cwd = v),
                    child: ListView(
                      shrinkWrap: true,
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      children: [
                        for (final r in _roots)
                          RadioListTile<String>(
                            enabled: !_busy,
                            contentPadding: const EdgeInsets.only(
                              left: 4,
                              right: 14,
                            ),
                            dense: true,
                            value: r.path,
                            title: Text(folderName(r.path)),
                            subtitle: Text(
                              r.path,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 11.5),
                            ),
                          ),
                        if (_cwd != null &&
                            !_roots.any(
                              (r) => bridgePathKey(r.path) == bridgePathKey(_cwd!),
                            ))
                          RadioListTile<String>(
                            enabled: !_busy,
                            contentPadding: const EdgeInsets.only(
                              left: 4,
                              right: 14,
                            ),
                            dense: true,
                            value: _cwd!,
                            title: Text(folderName(_cwd!)),
                            subtitle: Text(
                              _cwd!,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 11.5),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 4),
              Row(
                children: [
                  TextButton.icon(
                    onPressed: _busy ? null : _browse,
                    icon: const Icon(Icons.folder_open_rounded, size: 18),
                    label: const Text('瀏覽…'),
                  ),
                  TextButton.icon(
                    onPressed: _busy ? null : _manual,
                    icon: const Icon(Icons.edit_outlined, size: 18),
                    label: const Text('輸入路徑'),
                  ),
                ],
              ),
            ],
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_error!, style: TextStyle(color: scheme.error)),
              ),
            if (_authMethods.isNotEmpty) ...[
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  for (final method in _authMethods)
                    ChoiceChip(
                      label: Text(switch (method.id) {
                        'oauth-personal' => 'Google 帳號',
                        'oauth-business' => 'Gemini Enterprise',
                        'gemini-api-key' => 'Gemini API 金鑰',
                        'agent-platform' => 'Agent Platform',
                        _ => method.name,
                      }),
                      selected: _authMethodId == method.id,
                      onSelected: _busy
                          ? null
                          : (_) => setState(() => _authMethodId = method.id),
                    ),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                switch (_authMethodId) {
                  'gemini-api-key' => '使用電腦上的 GEMINI_API_KEY 設定。',
                  'agent-platform' => '使用電腦上的 API 金鑰或 Google Cloud 認證設定。',
                  _ => '請在電腦上完成登入，完成後會自動開始對話。',
                },
                style: TextStyle(color: scheme.onSurfaceVariant, fontSize: 12),
              ),
            ],
            const SizedBox(height: 16),
            FilledButton(
              onPressed:
                  _busy ||
                      _agentId == null ||
                      state.client?.isOnline != true ||
                      (_projectless
                          ? state.client?.supportsProjectless != true
                          : _cwd == null)
                  ? null
                  : _start,
              style: FilledButton.styleFrom(
                minimumSize: const Size.fromHeight(50),
              ),
              child: _busy
                  ? const SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : Text(_authMethodId == null ? '開始' : '登入並開始'),
            ),
          ],
        ),
      ),
    );
  }
}

/// Browse folders on the PC (within the allowed workspaces) and pick one.
class FolderPickerPage extends StatefulWidget {
  const FolderPickerPage({super.key, this.start});
  final String? start;

  @override
  State<FolderPickerPage> createState() => _FolderPickerPageState();
}

class _FolderPickerPageState extends State<FolderPickerPage> {
  String? _path;
  String? _parent;
  List<Map<String, dynamic>> _dirs = [];
  List<Map<String, dynamic>> _roots = [];
  bool _allowAllPaths = false;
  String? _error;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    _open(widget.start);
  }

  Future<void> _open(String? path) async {
    final client = AppScope.read(context).client!;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      if (path == null) {
        final r =
            await client.request('_codeaw/workspaces/list')
                as Map<String, dynamic>;
        _roots = (r['roots'] as List? ?? const [])
            .whereType<Map<String, dynamic>>()
            .toList();
        _allowAllPaths = r['allowAllPaths'] == true;
        _path = null;
        _parent = null;
        _dirs = [];
      } else {
        final r =
            await client.request('_codeaw/fs/list', {'path': path})
                as Map<String, dynamic>;
        _path = r['path'] as String;
        _parent = r['parent'] as String?;
        _dirs = (r['entries'] as List? ?? const [])
            .whereType<Map<String, dynamic>>()
            .where((e) => e['type'] == 'dir')
            .toList();
      }
    } on RpcError catch (e) {
      _error = e.detail;
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(_path == null ? '選擇資料夾' : folderName(_path!)),
        actions: [
          if (_path != null)
            IconButton(
              tooltip: '新增資料夾',
              icon: const Icon(Icons.create_new_folder_outlined),
              onPressed: _loading
                  ? null
                  : () async {
                      final path = await showCreateFolder(context, _path!);
                      if (path != null && mounted) await _open(path);
                    },
            ),
          if (_path != null)
            TextButton(
              onPressed: () => Navigator.pop(context, _path),
              child: const Text('選這裡'),
            ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              children: [
                if (_error != null)
                  Padding(
                    padding: const EdgeInsets.all(16),
                    child: Text(
                      _error!,
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  ),
                if (_path == null) ...[
                  if (!_allowAllPaths)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
                      child: Text(
                        '要瀏覽其他磁碟，請在電腦的 bridge 設定允許瀏覽所有磁碟與資料夾。開啟後，每台已配對的裝置都能讀取。',
                        style: TextStyle(
                          fontSize: 13,
                          height: 1.4,
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                  if (_roots.isEmpty)
                    const Padding(
                      padding: EdgeInsets.all(16),
                      child: Text(
                        'bridge 設定檔的 workspaces 還沒有任何資料夾。可以在電腦上的 ~/.codeaw/config.yaml 加入，或直接輸入路徑。',
                      ),
                    ),
                  for (final r in _roots)
                    ListTile(
                      leading: const Icon(Icons.folder_special_outlined),
                      title: Text('${r['name']}'),
                      subtitle: Text('${r['path']}'),
                      onTap: () => _open('${r['path']}'),
                    ),
                ] else ...[
                  ListTile(
                    leading: const Icon(Icons.arrow_upward_rounded),
                    title: Text(_parent == null ? '回到工作區清單' : '上一層'),
                    onTap: () => _open(_parent),
                  ),
                  for (final d in _dirs)
                    ListTile(
                      leading: const Icon(Icons.folder_outlined),
                      title: Text('${d['name']}'),
                      onTap: () => _open('${d['path']}'),
                    ),
                ],
              ],
            ),
    );
  }
}
