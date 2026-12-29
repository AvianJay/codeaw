import 'dart:async';

import 'package:flutter/material.dart';
import 'package:xterm/xterm.dart' as xterm;

import '../../app_state.dart';
import '../../data/bridge_client.dart';
import '../../data/models.dart';
import '../../data/terminal_controller.dart';
import '../common/adaptive.dart';
import '../common/widgets.dart';
import 'terminal_surface.dart';

class TerminalPage extends StatefulWidget {
  const TerminalPage({super.key, this.cwd = '', this.terminalId});
  final String cwd;
  final String? terminalId;

  @override
  State<TerminalPage> createState() => _TerminalPageState();
}

class _TerminalPageState extends State<TerminalPage> {
  late final TerminalHub _hub;
  bool _choosingFolder = false;
  ShellController? get _shell => _choosingFolder ? null : _hub.active;
  xterm.Terminal? _lastScreen;
  final _activeTabKey = GlobalKey();
  double? _tabsWidth;
  List<Map<String, dynamic>> _roots = [];
  bool _loadingRoots = false;
  String? _error;
  late final BridgeClient _client;
  StreamSubscription<void>? _connection;

  @override
  void initState() {
    super.initState();
    _client = AppScope.read(context).client!;
    _hub = AppScope.read(context).terminals!;
    _hub.addListener(_onHubChanged);
    _connection = _client.connected.listen((_) {
      if (!_hub.initialized) unawaited(_hub.show(cwd: widget.cwd, terminalId: widget.terminalId));
      unawaited(_loadRoots());
    });
    unawaited(_hub.show(cwd: widget.cwd, terminalId: widget.terminalId));
    unawaited(_loadRoots());
  }

  void _onHubChanged() {
    if (_lastScreen != _shell?.terminal) {
      _lastScreen = _shell?.terminal;
      _revealActiveTab();
    }
  }

  void _revealActiveTab() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final context = _activeTabKey.currentContext;
      if (mounted && context != null) {
        unawaited(Scrollable.ensureVisible(context, alignment: .5));
      }
    });
  }

  void _open(String cwd) {
    if (_hub.create(cwd) != null) setState(() => _choosingFolder = false);
  }

  void _select(ShellController c) {
    setState(() => _choosingFolder = false);
    _hub.select(c);
  }

  void _chooseFolder() {
    _hub.hide();
    setState(() => _choosingFolder = true);
    unawaited(_loadRoots());
  }

  Future<void> _loadRoots() async {
    if (!_client.isOnline || !_client.supportsTerminal || _loadingRoots) return;
    setState(() {
      _loadingRoots = true;
      _error = null;
    });
    try {
      final r =
          await _client.request('_codeaw/workspaces/list')
              as Map<String, dynamic>;
      if (mounted) {
        setState(
          () => _roots = (r['roots'] as List? ?? const [])
              .whereType<Map<String, dynamic>>()
              .toList(),
        );
      }
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _loadingRoots = false);
    }
  }

  @override
  void dispose() {
    _hub.removeListener(_onHubChanged);
    _hub.hide();
    _connection?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Listenable.merge([_client, _hub]),
      builder: (context, _) => _buildPage(context),
    );
  }

  Widget _buildPage(BuildContext context) {
    if (!_client.supportsTerminal) {
      return Scaffold(
        appBar: AppBar(title: const Text('終端機')),
        body: const Center(child: Text('這台 Bridge 不支援互動式終端機')),
      );
    }
    final c = _shell;
    final state = AppScope.of(context);
    final owner = state.showBridgeOwner ? state.bridgeLabel(_client.host) : null;
    final compact = c != null &&
        MediaQuery.sizeOf(context).height - MediaQuery.viewInsetsOf(context).bottom < 260;
    return Scaffold(
      appBar: compact ? null : AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(owner == null ? '終端機' : '終端機 · $owner',
              maxLines: 1, overflow: TextOverflow.ellipsis),
            Text(
              c == null ? '選擇電腦上的工作目錄'
                  : c.backend == null ? c.cwd : '${c.backend == 'tmux' ? 'tmux' : 'PTY'} · ${c.cwd}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 11.5),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: '新增終端機',
            icon: const Icon(Icons.add_rounded),
            onPressed: _hub.canCreate
                ? () => c == null ? _chooseFolder() : _open(c.cwd)
                : null,
          ),
          if (c != null) ...[
            PopupMenuButton<String>(
              tooltip: '更多',
              onSelected: (v) {
                if (v == 'restart') unawaited(c.restart());
                if (v == 'close') unawaited(_hub.close(c));
                if (v == 'clear') c.terminal.write('\x1b[2J\x1b[H\x1b[3J');
                if (v == 'folder') {
                  _chooseFolder();
                }
              },
              itemBuilder: (_) => [
                const PopupMenuItem(value: 'clear', child: Text('清除畫面')),
                PopupMenuItem(
                  value: 'close',
                  enabled: _client.isOnline && !c.loading,
                  child: const Text('關閉終端機'),
                ),
                PopupMenuItem(
                  value: 'restart',
                  enabled: _client.isOnline && !c.loading,
                  child: const Text('關閉並重開 shell'),
                ),
                PopupMenuItem(
                  value: 'folder',
                  enabled: _hub.canCreate,
                  child: const Text('在其他目錄新增'),
                ),
              ],
            ),
          ],
        ],
      ),
      body: Column(
        children: [
          if (compact) SizedBox(height: MediaQuery.paddingOf(context).top),
          if (compact && owner != null)
            Text(owner, maxLines: 1, overflow: TextOverflow.ellipsis),
          const ConnectionBanner(),
          if (!compact && _hub.controllers.isNotEmpty) _tabs(context),
          if (_hub.error != null)
            MaterialBanner(
              content: Text(_hub.error!),
              actions: [
                TextButton(onPressed: _hub.refresh, child: const Text('重試')),
              ],
            ),
          if (c?.error != null)
            MaterialBanner(
              content: Text(c!.error!),
              actions: [
                TextButton(onPressed: c.attach, child: const Text('重試')),
              ],
            ),
          if (c != null && c.exited)
            MaterialBanner(
              content: Text('Shell 已結束（退出碼 ${c.exitCode ?? '—'}）'),
              actions: [
                TextButton(
                  onPressed: _client.isOnline ? c.restart : null,
                  child: const Text('重新開啟'),
                ),
              ],
            ),
          if (_hub.loading || c?.loading == true)
            const LinearProgressIndicator(),
          Expanded(
            child: c == null
                ? _workspaceList()
                : TerminalSurface(
                    key: ObjectKey(c.terminal),
                    terminal: c.terminal,
                    canInput: c.canInput,
                  ),
          ),
        ],
      ),
    );
  }

  Widget _tabs(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Material(
      color: colors.surfaceContainerLow,
      child: LayoutBuilder(
        builder: (context, constraints) {
          if (_tabsWidth != constraints.maxWidth) {
            _tabsWidth = constraints.maxWidth;
            _revealActiveTab();
          }
        return SizedBox(
          width: double.infinity,
          height: 48,
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 8),
              child: Row(
                children: [
                  for (final (index, c) in _hub.controllers.indexed)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 3,
                        vertical: 5,
                      ),
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 240),
                        child: InputChip(
                          key: c == _shell ? _activeTabKey : ObjectKey(c),
                          selected: c == _shell,
                          avatar: Icon(
                            c.exited
                                ? Icons.stop_circle_outlined
                                : Icons.terminal_rounded,
                            size: 16,
                          ),
                          label: Text(
                            '${folderName(c.cwd)} · ${index + 1}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          tooltip: c.cwd,
                          onPressed: () => _select(c),
                          onDeleted: _client.isOnline && !c.loading
                              ? () => unawaited(_hub.close(c))
                              : null,
                          deleteButtonTooltipMessage: '關閉終端機 ${index + 1}',
                        ),
                      ),
                    ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _workspaceList() {
    if (_loadingRoots) return const Center(child: CircularProgressIndicator());
    if (_error != null) {
      return Center(
        child: TextButton(onPressed: _loadRoots, child: Text('$_error\n點一下重試')),
      );
    }
    if (_roots.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Text(
            _client.isOnline
                ? '尚無工作目錄，請在 bridge 設定 workspace 或先建立對話'
                : '連上 bridge 後選擇工作目錄',
          ),
        ),
      );
    }
    return ContentScrollFrame(
      builder: (context, padding) => ListView(
        padding: padding,
        children: [
          for (final root in _roots)
            ListTile(
              leading: const Icon(Icons.terminal_rounded),
              title: Text('${root['name'] ?? folderName('${root['path']}')}'),
              subtitle: Text('${root['path']}'),
              trailing: const Icon(Icons.chevron_right_rounded),
              onTap: _hub.canCreate ? () => _open('${root['path']}') : null,
            ),
        ],
      ),
    );
  }
}
