import 'dart:async';

import 'package:flutter/foundation.dart';

import '../acp/jsonrpc.dart';
import 'bridge_client.dart';

typedef Json = Map<String, dynamic>;

/// One memory or conversation in a list, whichever request it came from.
class MemoryEntry {
  MemoryEntry(this.json);
  final Json json;

  String get ref => '${json['ref'] ?? json['id'] ?? ''}';

  /// `memory` (Codeaw's own), `native_memory` or `conversation`.
  String get kind => json['kind'] as String? ??
      (ref.contains('conv:') ? 'conversation' : ref.contains('nat:') ? 'native_memory' : 'memory');
  bool get isConversation => kind == 'conversation';
  bool get isShared => kind == 'memory';
  String get title => '${json['title'] ?? ''}';
  String get excerpt => '${json['excerpt'] ?? json['body'] ?? ''}'.replaceAll(RegExp(r'\s+'), ' ').trim();
  String get agent => '${json['agent'] ?? json['owner'] ?? ''}';
  String get agentName => '${json['agentName'] ?? agent}';
  String get project => '${json['projectName'] ?? json['project'] ?? ''}';
  String? get sessionId => json['sessionId'] as String?;
  String? get bridge => json['bridge'] as String?;
  String? get bridgeId => json['bridgeId'] as String?;
  String get cwd => '${json['cwd'] ?? ''}';
  String get scope => '${json['scope'] ?? ''}';
  String get type => '${json['type'] ?? ''}';
  bool get archived => json['archived'] == true;
  bool get pinned => json['pinned'] == true;
  DateTime? get updated => memoryTime(json['updated']);

  /// Without the position of a hit inside a conversation.
  String get baseRef => ref.replaceFirst(RegExp(r'#\d+$'), '');
}

DateTime? memoryTime(Object? value) =>
    value is num && value > 0 ? DateTime.fromMillisecondsSinceEpoch(value.toInt()) : null;

List<Json> jsonList(Object? value) => [
  for (final item in value as List? ?? const [])
    if (item is Map) item.cast<String, dynamic>(),
];

/// The Memory Center's view of a bridge (`_codeaw/memory/*`).
class MemoryApi extends ChangeNotifier {
  MemoryApi(this.client) {
    _subs = [
      client.connected.listen((_) {
        if (client.supportsMemory) unawaited(refresh());
      }),
      client.memoryChanges.listen((what) {
        if (what != 'index') revision++;
        // An index run reports often; its numbers only matter while someone looks at them.
        _debounce ??= Timer(const Duration(milliseconds: 400), () {
          _debounce = null;
          unawaited(refresh());
        });
      }),
    ];
  }

  final BridgeClient client;
  late final List<StreamSubscription<void>> _subs;
  Timer? _debounce;
  bool _disposed = false;

  Json? status;
  Object? error;

  /// Rises whenever a list on screen may be out of date.
  int revision = 0;

  bool get supported => client.supportsMemory;
  bool get enabled => supported && status?['enabled'] != false;
  bool get canManage => status?['canManage'] == true;
  Json get policy => (status?['policy'] as Map?)?.cast<String, dynamic>() ?? {};
  Json get settings => (status?['settings'] as Map?)?.cast<String, dynamic>() ?? {};
  Json get counts => (status?['counts'] as Map?)?.cast<String, dynamic>() ?? {};
  int get pending => (counts['proposals'] as num?)?.toInt() ?? 0;
  List<Json> get sources => jsonList(status?['sources']);
  List<Json> get bridges => jsonList(status?['bridges']);
  List<Json> get projects => jsonList(status?['projects']);
  List<Json> get agents => jsonList(status?['agents']);
  String agentName(String id) =>
      agents.where((a) => a['id'] == id).firstOrNull?['name'] as String? ?? client.agent(id)?.name ?? (id == '*' ? '*' : id);

  Future<Json> call(String method, [Json params = const {}]) async {
    final result = await client.request('_codeaw/memory/$method', params);
    return (result as Map?)?.cast<String, dynamic>() ?? {};
  }

  Future<void> refresh() async {
    if (!supported) return;
    try {
      status = await call('status');
      error = null;
    } catch (e) {
      error = e;
    }
    _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  /// Runs a change and lets every open list load again.
  Future<Json> change(String method, [Json params = const {}]) async {
    final result = await call(method, params);
    revision++;
    await refresh();
    return result;
  }

  Future<void> savePolicy(Json changes) => change('policy', {'policy': {...policy, ...changes}});

  Future<void> saveSettings(Json changes) => change('settings', {'settings': {...settings, ...changes}});

  @override
  void dispose() {
    _disposed = true;
    _debounce?.cancel();
    for (final sub in _subs) {
      sub.cancel();
    }
    super.dispose();
  }
}

/// The newer version when someone else changed a memory first.
Json? memoryConflict(Object error) {
  final data = error is RpcError ? error.data : null;
  return data is Map && data['memory'] == 'conflict' ? (data['current'] as Map?)?.cast<String, dynamic>() : null;
}

/// The existing memory that says the same.
Json? memoryDuplicate(Object error) {
  final data = error is RpcError ? error.data : null;
  return data is Map && data['memory'] == 'duplicate' ? (data['existing'] as Map?)?.cast<String, dynamic>() : null;
}
