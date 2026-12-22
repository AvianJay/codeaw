import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../app_state.dart';
import '../../data/host.dart';
import '../common/adaptive.dart';

Future<void> showHostSheet(BuildContext context) => showAdaptiveSheet<void>(
  context: context,
  builder: (_) => const _HostSheet(),
);

class _HostSheet extends StatefulWidget {
  const _HostSheet();

  @override
  State<_HostSheet> createState() => _HostSheetState();
}

class _HostSheetState extends State<_HostSheet> {
  HostConfig? _switching;
  String? _error;

  Future<void> _select(HostConfig host) async {
    final state = AppScope.read(context);
    final router = GoRouter.of(context);
    if (identical(state.host, host)) {
      Navigator.pop(context);
      return;
    }
    setState(() {
      _switching = host;
      _error = null;
    });
    try {
      await state.setHost(host);
      if (mounted) Navigator.pop(context);
      router.go('/');
    } catch (_) {
      if (mounted) {
        setState(() {
          _switching = null;
          _error = '無法切換電腦，請再試一次';
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    if (state.subbridges == null) return _sheet(context, state);
    return ListenableBuilder(
      listenable: Listenable.merge([state.client, state.subbridges]),
      builder: (context, _) => _sheet(context, state),
    );
  }

  Widget _sheet(BuildContext context, AppState state) {
    final scheme = Theme.of(context).colorScheme;
    String description(HostConfig host) {
      final address = HostConfig.httpBase(host.urls.first).authority;
      final peer = state.subbridges?.peers
          .where((p) => p.bridgeId == host.bridgeId)
          .firstOrNull;
      if (peer == null || state.client?.isOnline != true) return address;
      return '${peer.online ? "線上" : "離線"} · $address';
    }
    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
            child: Text('切換電腦', style: Theme.of(context).textTheme.titleLarge),
          ),
          Flexible(
            child: ListView(
              shrinkWrap: true,
              children: [
                for (final host in state.hosts)
                  ListTile(
                    leading: Icon(host.importedFrom == null
                        ? Icons.computer_rounded : Icons.dns_outlined),
                    title: Text(
                      state.bridgeLabel(host),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    // The check mark already says which one is in use.
                    subtitle: Text(
                      description(host),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    selected: identical(state.host, host),
                    trailing: identical(_switching, host)
                        ? const SizedBox(
                            width: 20,
                            height: 20,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : identical(state.host, host)
                        ? Icon(Icons.check_rounded, color: scheme.primary)
                        : null,
                    onTap: _switching == null ? () => _select(host) : null,
                  ),
              ],
            ),
          ),
          const Divider(height: 1),
          if (state.hosts.any((h) => h.bridgeId != null))
            ListTile(
              leading: const Icon(Icons.all_inbox_outlined),
              title: const Text('所有電腦 · All Bridges'),
              onTap: _switching == null
                  ? () {
                      final router = GoRouter.of(context);
                      Navigator.pop(context);
                      router.go('/all-bridges');
                    }
                  : null,
            ),
          if (state.host?.bridgeId != null || state.client?.supportsSubbridges == true)
            ListTile(
              leading: const Icon(Icons.hub_outlined),
              title: const Text('管理 Subbridge'),
              onTap: _switching == null
                  ? () {
                      final router = GoRouter.of(context);
                      Navigator.pop(context);
                      router.push('/subbridges');
                    }
                  : null,
            ),
          ListTile(
            leading: const Icon(Icons.add_rounded),
            title: const Text('新增電腦'),
            onTap: _switching == null
                ? () {
                    final router = GoRouter.of(context);
                    Navigator.pop(context);
                    router.push('/pair');
                  }
                : null,
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
              child: Text(_error!, style: TextStyle(color: scheme.error)),
            ),
          const SizedBox(height: 8),
        ],
      ),
    );
  }
}
