import 'dart:async';

import 'package:app_links/app_links.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import 'app_state.dart';
import 'data/host.dart';
import 'ui/chat/chat_page.dart';
import 'ui/usage/run_activity.dart';
import 'ui/companion/companion_manage.dart';
import 'ui/companion/companion_page.dart';
import 'ui/common/app_theme.dart';
import 'ui/common/launch_splash.dart';
import 'ui/files/file_view_page.dart';
import 'ui/files/files_page.dart';
import 'ui/files/git_page.dart';
import 'ui/memory/memory_item_page.dart';
import 'ui/memory/memory_page.dart';
import 'ui/memory/memory_settings.dart';
import 'ui/pair/pair_page.dart';
import 'ui/sessions/all_bridges.dart';
import 'ui/settings/agent_config_page.dart';
import 'ui/settings/agents_page.dart';
import 'ui/settings/settings_page.dart';
import 'ui/settings/subbridges_page.dart';
import 'ui/settings/termux_page.dart';
import 'ui/settings/update_page.dart';
import 'ui/settings/update_prompt.dart';
import 'ui/terminal/terminal_page.dart';
import 'ui/remote_desktop/remote_desktop_page.dart';
import 'ui/usage/cpa_usage_page.dart';
import 'ui/workspace/workspace_shell.dart';
import 'util/browser_location.dart';
import 'util/desktop_launch_stub.dart'
    if (dart.library.io) 'util/desktop_launch_io.dart';

String sessionRoute(String id) => '/session?id=${Uri.encodeQueryComponent(id)}';

Future<void> main([List<String> args = const []]) async {
  WidgetsFlutterBinding.ensureInitialized();
  final launchPairing = kIsWeb
      ? PairingLink.fromBrowserUri(Uri.base)
      : PairingLink.fromDesktopArgs(await desktopLaunchArgs(args));
  if (kIsWeb && launchPairing != null) clearBrowserPairing();
  late final GoRouter router;
  late final AppState state;
  state = AppState(
    HostStore(),
    openSession: (id) => router.go(state.routeForSession(id)),
  )..pendingPairing = launchPairing;
  router = createAppRouter(state, autoPair: launchPairing != null);
  unawaited(state.load());
  runApp(CodeawApp(state: state, router: router));
}

GoRouter createAppRouter(
  AppState state, {
  bool autoPair = false,
  String? initialLocation,
}) => GoRouter(
  initialLocation: autoPair ? '/pair' : initialLocation,
  overridePlatformDefaultLocation: autoPair || initialLocation != null,
  refreshListenable: state,
  redirect: (context, s) {
    if (!state.loaded) return null;
    final atPair = s.matchedLocation == '/pair';
    if (!state.paired && !atPair && s.matchedLocation != '/updates') {
      return '/pair';
    }
    return null;
  },
  routes: [
    GoRoute(path: '/updates', builder: (_, _) => const UpdatePage()),
    GoRoute(path: '/all-bridges', builder: (_, _) => const AllBridgesPage()),
    GoRoute(
      path: '/pair',
      builder: (_, _) => PairPage(autoPair: autoPair),
    ),
    ShellRoute(
      builder: (_, s, child) => WorkspaceShell(
        key: ObjectKey(state.client),
        location: s.uri,
        child: child,
      ),
      routes: [
        GoRoute(path: '/', builder: (_, _) => const WorkspaceHome()),
        GoRoute(
          path: '/session',
          builder: (_, s) => ChatPage(
            key: ValueKey(s.uri.queryParameters['id']),
            sessionId: s.uri.queryParameters['id'] ?? '',
            cwd: s.uri.queryParameters['cwd'],
          ),
        ),
        GoRoute(
          path: '/files',
          builder: (_, s) => FilesPage(
            key: ValueKey(s.uri.queryParameters['path']),
            path: s.uri.queryParameters['path'] ?? '',
          ),
        ),
        GoRoute(
          path: '/file',
          builder: (_, s) => FileViewPage(
            key: ValueKey(s.uri.toString()),
            path: s.uri.queryParameters['path'] ?? '',
            line: int.tryParse(s.uri.queryParameters['line'] ?? ''),
          ),
        ),
        GoRoute(
          path: '/git',
          builder: (_, s) => GitPage(
            key: ValueKey(s.uri.queryParameters['cwd']),
            cwd: s.uri.queryParameters['cwd'] ?? '',
          ),
        ),
        GoRoute(path: '/companion', builder: (_, _) => const CompanionPage()),
        GoRoute(
          path: '/companion/manage',
          builder: (_, s) => CompanionManagePage(key: ValueKey(s.uri.toString()), tab: s.uri.queryParameters['tab'], schedule: s.uri.queryParameters['schedule'], task: s.uri.queryParameters['task']),
        ),
        GoRoute(
          path: '/memory',
          builder: (_, s) => MemoryCenterPage(key: ValueKey(s.uri.toString()), tab: s.uri.queryParameters['tab'], query: s.uri.queryParameters['q']),
        ),
        GoRoute(
          path: '/memory/item',
          builder: (_, s) => MemoryItemPage(key: ValueKey(s.uri.toString()), id: s.uri.queryParameters['id'] ?? ''),
        ),
        GoRoute(
          path: '/memory/manage',
          builder: (_, s) => MemoryManagePage(key: ValueKey(s.uri.toString()), section: s.uri.queryParameters['section'] ?? 'sharing'),
        ),
        GoRoute(path: '/settings', builder: (_, _) => const SettingsPage()),
        GoRoute(
          path: '/agents',
          builder: (_, s) => AgentsPage(
            key: ValueKey(s.uri.toString()),
            initialTab: s.uri.queryParameters['tab'],
          ),
        ),
        GoRoute(
          path: '/agents/config',
          builder: (_, s) => AgentConfigPage(
            key: ValueKey(s.uri.toString()),
            agentId: s.uri.queryParameters['id'] ?? '',
            initialFileId: s.uri.queryParameters['file'],
          ),
        ),
        GoRoute(path: '/termux', builder: (_, _) => const TermuxPage()),
        GoRoute(path: '/subbridges', builder: (_, _) => const SubbridgesPage()),
        GoRoute(path: '/runs', builder: (_, s) => RunActivityPage(key: ValueKey(s.uri.toString()),
          session: s.uri.queryParameters['session'], runId: s.uri.queryParameters['run'], promptId: s.uri.queryParameters['prompt'])),
        GoRoute(path: '/usage', builder: (_, _) => const CpaUsagePage()),
        GoRoute(path: '/desktop', builder: (_, _) => const RemoteDesktopPage()),
        GoRoute(
          path: '/terminal',
          builder: (_, s) => TerminalPage(
            key: ValueKey(s.uri.toString()),
            cwd: s.uri.queryParameters['cwd'] ?? '',
            terminalId: s.uri.queryParameters['id'],
          ),
        ),
      ],
    ),
  ],
);

class CodeawApp extends StatefulWidget {
  const CodeawApp({super.key, required this.state, required this.router});
  final AppState state;
  final GoRouter router;

  @override
  State<CodeawApp> createState() => _CodeawAppState();
}

class _CodeawAppState extends State<CodeawApp> {
  late final AppLifecycleListener _lifecycle;
  StreamSubscription<Uri>? _links;
  bool _platformFeaturesScheduled = false;
  final _messenger = GlobalKey<ScaffoldMessengerState>();
  bool _foreground = true;
  String? _viewing;
  Object? _presenceClient;
  ScaffoldFeatureController<SnackBar, SnackBarClosedReason>? _notice;
  String? _noticeSession;

  @override
  void initState() {
    super.initState();
    unawaited(widget.state.updater.initialize());
    _lifecycle = AppLifecycleListener(onStateChange: _onLifecycle);
    widget.router.routerDelegate.addListener(_onRoute);
    widget.state.addListener(_onRoute);
    WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) _onRoute(); });
    widget.state.notifier.onForegroundNotice = _showNotice;
    if (!kIsWeb) {
      final appLinks = AppLinks();
      _links = appLinks.uriLinkStream.listen(_onLink);
    }
  }

  void _onLifecycle(AppLifecycleState s) {
    final foreground = s == AppLifecycleState.resumed;
    widget.state.notifier.foreground = foreground;
    widget.state.liveActivity.foreground = foreground;
    _foreground = foreground;
    widget.state.client?.setForeground(foreground, activeSessionId: _viewing);
    widget.state.subbridges?.foreground(foreground);
    if (foreground) unawaited(widget.state.liveActivity.refresh());
    if (!foreground) unawaited(widget.state.hub?.persist() ?? Future.value());
    if (!foreground) {
      unawaited(widget.state.sessions?.persist() ?? Future.value());
    }
    widget.state.androidLiveActivity.visible =
        foreground || s == AppLifecycleState.inactive;
  }

  /// Background progress follows the conversation on screen.
  void _onRoute() {
    final router = widget.router;
    final uri = router.routerDelegate.currentConfiguration.isEmpty
        ? null
        : router.state.uri;
    final viewing = uri?.path == '/session'
        ? uri!.queryParameters['id']
        : uri?.path == '/companion'
        ? widget.state.companionHome
        : null;
    widget.state.notifier.viewingInbox = uri?.path == '/';
    widget.state.androidLiveActivity.viewing = viewing;
    if (viewing == _viewing && identical(_presenceClient, widget.state.client)) return;
    // The bridge skips an agent's notification for the chat that is on screen.
    if (!identical(_presenceClient, widget.state.client) ||
        (viewing != null && viewing == _noticeSession)) {
      _notice?.close();
      _notice = null;
    }
    _presenceClient = widget.state.client;
    _viewing = viewing;
    widget.state.client?.setForeground(_foreground, activeSessionId: viewing);
  }

  /// An agent's `notify` while the app is open on another screen.
  void _showNotice(String sessionId, String title, String body) {
    _notice?.close();
    final source = widget.state.client;
    _noticeSession = sessionId;
    final notice = _notice = _messenger.currentState?.showSnackBar(
      SnackBar(
        duration: const Duration(seconds: 6),
        content: Text.rich(
          TextSpan(
            children: [
              TextSpan(text: '$title\n', style: const TextStyle(fontWeight: FontWeight.w600)),
              TextSpan(text: body),
            ],
          ),
          maxLines: 4,
          overflow: TextOverflow.ellipsis,
        ),
        action: SnackBarAction(
          label: '查看',
          onPressed: () {
            if (identical(source, widget.state.client)) {
              widget.router.go(widget.state.routeForSession(sessionId));
            }
          },
        ),
      ),
    );
    notice?.closed.then((_) { if (identical(_notice, notice)) _notice = null; });
  }

  void _onLink(Uri uri) {
    if (uri.scheme != 'codeaw') return;
    if (uri.host == 'session') {
      final id = Uri.decodeComponent(uri.path.replaceFirst('/', ''));
      if (id.isNotEmpty && widget.state.paired) {
        widget.router.go(widget.state.routeForSession(id));
      }
    } else if (uri.host == 'pair') {
      final link = PairingLink.parse(uri.toString());
      if (link != null) {
        widget.state.pendingPairing = link;
        widget.router.go('/pair');
      }
    }
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    widget.state.removeListener(_onRoute);
    widget.router.routerDelegate.removeListener(_onRoute);
    _links?.cancel();
    super.dispose();
  }

  ThemeData _theme(Brightness b) => codeawTheme(b);

  Widget _app() {
    if (!widget.state.loaded) {
      return MaterialApp(
        theme: _theme(Brightness.light),
        darkTheme: _theme(Brightness.dark),
        home: const Scaffold(body: Center(child: CircularProgressIndicator())),
      );
    }
    if (!_platformFeaturesScheduled) {
      _platformFeaturesScheduled = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(widget.state.initializePlatformFeatures());
      });
    }
    return MaterialApp.router(
      title: 'codeaw',
      scaffoldMessengerKey: _messenger,
      debugShowCheckedModeBanner: false,
      theme: _theme(Brightness.light),
      darkTheme: _theme(Brightness.dark),
      themeMode: widget.state.themeMode,
      routerConfig: widget.router,
      builder: (context, child) => AppUpdatePrompt(
        updater: widget.state.updater,
        bridge: widget.state.client,
        navigatorKey: widget.router.routerDelegate.navigatorKey,
        routes: widget.router.routerDelegate,
        isUpdatePage: () => widget.router.state.uri.path == '/updates',
        openUpdates: () => unawaited(widget.router.push('/updates')),
        child: child!,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return AppScope(
      state: widget.state,
      child: ListenableBuilder(
        listenable: widget.state,
        // Wraps both branches, so the animation carries on when loading finishes.
        builder: (context, _) =>
            LaunchSplash(ready: widget.state.loaded, child: _app()),
      ),
    );
  }
}
