import 'dart:async';

import 'package:flutter/foundation.dart';

import 'bridge_client.dart';

const defaultCompanionName = 'Orchestrator';
const orchestratorPreset = 'orchestrator';
const orchestratorPersonality =
    'A practical assistant with a dry sense of humor: curious enough to check, direct about what did not work, and willing to do the follow-through.';

String? _companionName(Object? value) => value is String && value.trim().isNotEmpty ? value : null;

/// What `initialize` says about the bridge's built-in companion.
class CompanionBrief {
  const CompanionBrief({
    required this.enabled,
    required this.configured,
    required this.agentId,
    required this.name,
    this.petId,
    this.homeSessionId,
    this.supportsOrchestratorSession = false,
  });

  final bool enabled;
  final bool configured;
  final String agentId;
  final String name;
  final String? petId;
  final String? homeSessionId;
  final bool supportsOrchestratorSession;

  static CompanionBrief? fromJson(Object? json) {
    if (json is! Map || json['supported'] != true) return null;
    return CompanionBrief(
      enabled: json['enabled'] == true,
      configured: json['configured'] == true,
      agentId: json['agentId'] as String? ?? 'companion',
      name: _companionName(json['name']) ?? defaultCompanionName,
      petId: json['petId'] as String?,
      homeSessionId: json['homeSessionId'] as String?,
      supportsOrchestratorSession: json['orchestratorSession'] == true,
    );
  }
}

class CompanionPet {
  const CompanionPet(this.id, this.displayName, this.description);
  final String id;
  final String displayName;
  final String description;

  factory CompanionPet.fromJson(Map<String, dynamic> j) => CompanionPet(
        '${j['id']}',
        j['displayName'] as String? ?? '${j['id']}',
        j['description'] as String? ?? '',
      );
}

class CompanionInfo {
  CompanionInfo(this.json);
  final Map<String, dynamic> json;

  bool get enabled => json['enabled'] == true;
  bool get configured => json['configured'] == true;
  String get agentId => json['agentId'] as String? ?? 'companion';
  String? get homeSessionId => json['homeSessionId'] as String?;
  String get baseUrl => json['baseUrl'] as String? ?? '';
  String get model => json['model'] as String? ?? '';
  String get effort => json['effort'] as String? ?? 'medium';
  bool get fast => json['fast'] == true;
  bool get supportsWorkflowSettings => json['orchestratorMode'] is bool && json['autoApproveMemory'] is bool;
  bool get orchestratorMode => json['orchestratorMode'] == true;
  bool get autoApproveMemory => json['autoApproveMemory'] == true;
  Map<String, bool> get toolGroups {
    final raw = json['toolGroups'] as Map?;
    return {
      'scripts': raw?['scripts'] != false,
      'creative': raw?['creative'] != false,
      'web': raw?['web'] != false,
      'orchestrator': raw?['orchestrator'] != false,
    };
  }
  bool get supportsToolGroups => json['toolGroups'] is Map;
  String? get personaPreset => json['personaPreset'] as String?;
  String get mode => json['mode'] as String? ?? 'ask';
  String? get utilityModel => json['utilityModel'] as String?;
  String? get imageModel => json['imageModel'] as String?;
  bool get supportsImageTool => json['supportsImageTool'] == true;
  Map<String, dynamic> get persona => (json['persona'] as Map?)?.cast<String, dynamic>() ?? const {};
  String? get configuredName => _companionName(persona['name']) ?? _companionName(json['name']);
  String get name => configuredName ?? defaultCompanionName;
  String get personality => persona['personality'] as String? ?? '';
  String? get personaRevision => json['personaRevision'] as String?;
  String get language => persona['language'] as String? ?? '繁體中文';
  String? get petId => persona['petId'] as String?;
  Map<String, dynamic> get briefing => (json['briefing'] as Map?)?.cast<String, dynamic>() ?? const {};
  Map<String, dynamic> get checkins => (json['checkins'] as Map?)?.cast<String, dynamic>() ?? const {};
  Map<String, dynamic>? get quietHours => (json['quietHours'] as Map?)?.cast<String, dynamic>();
  bool get importClaudeMcp => json['importClaudeMcp'] == true;
  List<String> get disabledMcpServers => ((json['disabledMcpServers'] as List?) ?? const []).map((e) => '$e').toList();
  List<({String name, String source})> get mcpServers => ((json['mcpServers'] as List?) ?? const [])
      .whereType<Map>()
      .map((e) => (name: '${e['name']}', source: '${e['source'] ?? ''}'))
      .toList();
  bool get supportsAnimations => json['supportsAnimations'] == true;
  bool get supportsChannels => json['channels'] is List;
  List<CompanionChannel> get channels => [
    for (final channel in json['channels'] is List ? json['channels'] as List : const [])
      if (channel case {'kind': final String kind, 'state': final String state}
          when const {'telegram', 'discord', 'imessage'}.contains(kind))
        (kind: kind, state: state, inbound: channel['inbound'] == true, reactions: channel['reactions'] == true),
  ];
  bool get animationPlayOnIdle => json['animationPlayOnIdle'] == true;
  int get animationFrameMs {
    final value = json['animationFrameMs'];
    return value is int && value >= 80 && value <= 300 ? value : 125;
  }

  List<ArtDraft> get artDrafts => [
    for (final draft in (json['artDrafts'] as List? ?? const []).take(4))
      if (draft case {'kind': final String kind, 'prompt': final String prompt}
          when (kind == 'animation' || kind == 'portrait') && prompt.trim().isNotEmpty && prompt.length <= 1500)
        (
          id: draft['id'] is String ? draft['id'] as String : '',
          animated: kind == 'animation',
          prompt: prompt,
          action: draft['action'] is String ? draft['action'] as String : 'working',
          target: draft['target'] is String ? draft['target'] as String : 'working',
        ),
  ];

  List<CompanionSkill> get skills => [
    for (final skill in json['skills'] as List? ?? const [])
      if (skill case {'id': final String id, 'title': final String title, 'description': final String description})
        (
          id: id,
          title: title,
          description: description,
          source: skill['source'] as String? ?? 'builtin',
          editable: skill['editable'] == true,
        ),
  ];

  List<CompanionPet> get pets => ((json['pets'] as List?) ?? const [])
      .whereType<Map<String, dynamic>>()
      .map(CompanionPet.fromJson)
      .toList();
}

typedef ArtDraft = ({String id, bool animated, String prompt, String action, String target});
typedef CompanionSkill = ({String id, String title, String description, String source, bool editable});
typedef CompanionChannel = ({String kind, String state, bool inbound, bool reactions});

class CompanionMemory {
  CompanionMemory(this.json);
  final Map<String, dynamic> json;
  String get name => '${json['name']}';
  String get description => json['description'] as String? ?? '';
  String get type => json['type'] as String? ?? 'user';
  String? get when => json['when'] as String?;
  String get updated => json['updated'] as String? ?? '';
}

class MemoryProposal {
  MemoryProposal(this.json);
  final Map<String, dynamic> json;
  String get id => json['id'] as String;
  String get op => json['op'] as String;
  String get source => json['source'] as String;
  bool get automatic => json['origin'] == 'extraction';
  bool get replacing => json['baseRevision'] != null;
  Map<String, dynamic>? get input => json['input'] as Map<String, dynamic>?;
  String get name => op == 'profile' ? '核心檔案' : (input?['name'] ?? json['name']) as String;
  String get action => switch (op) {
    'profile' => '更新核心檔案',
    'delete' => '忘記記憶',
    _ => replacing ? '更新記憶' : '新增記憶',
  };
}

typedef CompanionMemories = ({
  Map<String, dynamic>? usage,
  bool hasProfileHistory,
  String profile,
  List<CompanionMemory> memories,
  List<MemoryProposal> proposals,
  List<({String id, String name, DateTime deletedAt})> deleted,
});

class CompanionSchedule {
  CompanionSchedule(this.json);
  final Map<String, dynamic> json;
  String get id => '${json['id']}';
  String get label => json['label'] as String? ?? '';
  String get prompt => json['prompt'] as String? ?? '';
  String get kind => json['kind'] as String? ?? 'once';
  bool get enabled => json['enabled'] == true;
  String? get reviewId => json['reviewId'] as String?;
  bool get needsReview => reviewId != null;
  bool get silentAllowed => json['silentAllowed'] == true;
  List<String> get allowedTools => ((json['allowedTools'] as List?) ?? const []).whereType<String>().toList();
  String? get builtin => json['builtin'] as String?;
  String? get createdBy => json['createdBy'] as String?;
  DateTime? get nextRun => DateTime.tryParse(json['nextRun'] as String? ?? '')?.toLocal();
  DateTime? get lastRun => DateTime.tryParse(json['lastRun'] as String? ?? '')?.toLocal();
  String? get lastStatus => json['lastStatus'] as String?;

  /// A short description of when it runs, e.g. "每天 07:30".
  String get when {
    const days = ['日', '一', '二', '三', '四', '五', '六'];
    switch (kind) {
      case 'once':
        final at = DateTime.tryParse(json['at'] as String? ?? '')?.toLocal();
        return at == null ? '一次' : '一次 · ${_date(at)}';
      case 'daily':
        return '每天 ${json['time']}';
      case 'weekly':
        final list = ((json['days'] as List?) ?? const []).map((d) => days[(d as num).toInt() % 7]).join('、');
        return '每週$list ${json['time']}';
      case 'interval':
        final every = (json['everyMinutes'] as num?)?.toInt() ?? 0;
        final span = every % 60 == 0 ? '${every ~/ 60} 小時' : '$every 分鐘';
        return '每 $span${json['from'] != null ? '（${json['from']}–${json['to']}）' : ''}';
      default:
        return 'cron ${json['cron']}';
    }
  }

  static String _date(DateTime d) =>
      '${d.month}/${d.day} ${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
}

class CompanionTool {
  CompanionTool(this.json);
  final Map<String, dynamic> json;
  String get name => json['name'] as String;
  String get id => json['id'] as String;
  String get source => json['source'] as String;
  String get capability => json['capability'] as String;
  String get risk => json['risk'] as String;
  String get approval => json['approval'] as String;
  bool get available => json['available'] == true;
  bool get scheduled => json['scheduled'] == true;
  String? get reason => json['reason'] as String?;
}

typedef CompanionCatalog = ({List<CompanionTool> tools, bool discovered});

class CompanionActivity {
  CompanionActivity(this.json);
  final Map<String, dynamic> json;
  DateTime? get at => DateTime.tryParse(json['at'] as String? ?? '')?.toLocal();
  String get label => json['label'] as String? ?? '';
  String get status => json['status'] as String? ?? '';
  String? get note => json['note'] as String?;
  String? get sessionId => json['sessionId'] as String?;
}

/// The companion's settings, memory and schedules, read and changed through the bridge.
class CompanionApi extends ChangeNotifier {
  CompanionApi(this.client) {
    // Keeps settings (and the main chat's id) current across reconnects.
    _connected = client.connected.listen((_) {
      if (client.companion?.enabled == true) refresh();
    });
    _changes = client.messages.listen((event) {
      if (event.method == '_codeaw/companion/personaChanged') unawaited(refresh());
    });
  }
  final BridgeClient client;
  StreamSubscription<void>? _connected;
  late final StreamSubscription<SessionMessage> _changes;
  bool _disposed = false;

  @override
  void dispose() {
    _disposed = true;
    _changes.cancel();
    _connected?.cancel();
    super.dispose();
  }

  CompanionInfo? info;
  Object? error;
  bool loading = false;

  Future<Map<String, dynamic>> _call(String method, [Map<String, dynamic> params = const {}]) async {
    final r = await client.request('_codeaw/companion/$method', params);
    return (r as Map?)?.cast<String, dynamic>() ?? const {};
  }

  Future<CompanionInfo?> refresh() async {
    loading = true;
    notifyListeners();
    try {
      info = CompanionInfo(await _call('get'));
      error = null;
    } catch (e) {
      error = e;
    } finally {
      loading = false;
      if (!_disposed) notifyListeners();
    }
    return info;
  }

  Future<CompanionInfo> configure(Map<String, dynamic> settings) async {
    info = CompanionInfo(await _call('configure', {'settings': settings}));
    if (!_disposed) notifyListeners();
    return info!;
  }

  Future<CompanionInfo?> reviewArt(String sessionId, String draftId) async {
    final review = CompanionInfo(await _call('art/review', {'sessionId': sessionId, 'draftId': draftId}));
    final drafts = review.artDrafts;
    return drafts.length == 1 && drafts.first.id == draftId ? review : null;
  }

  Future<Map<String, dynamic>> discoverModels(Map<String, dynamic> endpoint, {bool refresh = false}) =>
      _call('models', {...endpoint, 'refresh': refresh});

  Future<Map<String, dynamic>> provisionCpa(String endpoint, {String? managementKey}) =>
      _call('provisionCpa', {'endpoint': endpoint, 'managementKey': ?managementKey, 'confirm': true});

  Future<String> home() async => '${(await _call('home'))['sessionId']}';

  Future<Map<String, dynamic>> tasks() => _call('tasks/list');
  Future<Map<String, dynamic>> exportProfile() => _call('profile/export');
  Future<void> createTask(Map<String, dynamic> task) => _call('tasks/create', {'task': task});
  Future<void> updateTask(String id, Map<String, dynamic> task) => _call('tasks/update', {'id': id, 'task': task});
  Future<void> setTaskState(String id, String state) => _call('tasks/state', {'id': id, 'state': state});
  Future<Map<String, dynamic>> runTask(String id, String requestId) => _call('tasks/run', {'id': id, 'requestId': requestId});

  Future<Map<String, dynamic>> orchestrator() => _call('orchestrator/get');
  Future<void> upsertTicket(Map<String, dynamic> ticket) => _call('orchestrator/ticket/upsert', {'ticket': ticket});
  Future<void> deleteTicket(String id) => _call('orchestrator/ticket/delete', {'id': id});
  Future<void> resolveOrchestratorInbox(String id, String resolution) => _call('orchestrator/inbox/resolve', {'id': id, 'resolution': resolution});
  Future<void> cancelOrchestratorRun(String runId) => _call('orchestrator/run/cancel', {'runId': runId});

  Future<({String sessionId, String cwd})> createOrchestratorSession({
    String? cwd,
    bool projectless = false,
    String? ticketId,
    String? title,
  }) async {
    final res = await _call('orchestrator/session/new', {
      if (cwd != null && cwd.isNotEmpty) 'cwd': cwd,
      if (projectless) 'projectless': true,
      if (ticketId != null && ticketId.isNotEmpty) 'ticketId': ticketId,
      if (title != null && title.isNotEmpty) 'title': title,
    });
    return (
      sessionId: '${res['sessionId'] ?? ''}',
      cwd: '${res['cwd'] ?? ''}',
    );
  }

  Future<Map<String, dynamic>> channelSettings() => _call('channels/get');
  Future<Map<String, dynamic>> configureChannel(String kind, Map<String, dynamic>? config) async {
    final result = await _call('channels/configure', {'kind': kind, 'config': config});
    await refresh();
    return result;
  }

  Future<({String text, String model})> transcribeAudio(Uint8List bytes, String filename, {String? mimeType}) =>
      client.transcribeCompanionAudio(bytes, filename, mimeType: mimeType);

  Future<Map<String, dynamic>> readSkill(String id) async =>
      ((await _call('skills/read', {'id': id}))['skill'] as Map?)?.cast<String, dynamic>() ?? const {};
  Future<void> writeSkill({required String id, required String title, required String description, required String body}) async {
    await _call('skills/write', {'id': id, 'title': title, 'description': description, 'body': body});
    await refresh();
  }
  Future<void> deleteSkill(String id) async {
    await _call('skills/delete', {'id': id});
    await refresh();
  }

  Future<CompanionCatalog> catalog() async {
    final r = await _call('tools/list');
    return (
      discovered: r['discovered'] == true,
      tools: (r['tools'] as List).whereType<Map<String, dynamic>>().map(CompanionTool.new).toList(),
    );
  }

  Future<CompanionMemories> memories() async {
    final r = await _call('memory/list');
    return (
      usage: r['usage'] as Map<String, dynamic>?,
      hasProfileHistory: r['hasProfileHistory'] == true,
      proposals: ((r['proposals'] as List?) ?? const []).whereType<Map<String, dynamic>>().map(MemoryProposal.new).toList(),
      deleted: ((r['deleted'] as List?) ?? const []).whereType<Map<String, dynamic>>().map((d) =>
          (id: d['id'] as String, name: d['name'] as String, deletedAt: DateTime.parse(d['deletedAt'] as String).toLocal())).toList(),
      profile: r['profile'] as String? ?? '',
      memories: ((r['memories'] as List?) ?? const []).whereType<Map<String, dynamic>>().map(CompanionMemory.new).toList(),
    );
  }

  Future<({CompanionMemory entry, String body})> readMemory(String name) async {
    final r = await _call('memory/read', {'name': name});
    return (entry: CompanionMemory((r['entry'] as Map).cast<String, dynamic>()), body: r['body'] as String? ?? '');
  }

  Future<Map<String, dynamic>> memoryHistory(String name) => _call('memory/history', {'name': name});

  Future<void> writeMemory({required String name, required String description, required String type, required String body, String? when}) =>
      _call('memory/write', {'name': name, 'description': description, 'type': type, 'body': body, 'when': ?when});

  Future<void> reviewMemory(String id, bool accept) => _call('memory/review', {'id': id, 'accept': accept});

  Future<void> restoreMemory(String id) => _call('memory/restore', {'id': id});

  Future<void> deleteMemory(String name) => _call('memory/delete', {'name': name});

  Future<void> setProfile(String text) => _call('profile/set', {'text': text});

  Future<List<CompanionSchedule>> schedules() async =>
      ((await _call('schedules/list'))['schedules'] as List? ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(CompanionSchedule.new)
          .toList();

  Future<void> upsertSchedule(Map<String, dynamic> schedule) => _call('schedules/upsert', {'schedule': schedule});

  Future<void> approveSchedule(String id, String reviewId) => _call('schedules/approve', {'id': id, 'reviewId': reviewId});

  Future<void> enableSchedule(String id, bool enabled) => _call('schedules/enable', {'id': id, 'enabled': enabled});

  Future<void> deleteSchedule(String id) => _call('schedules/delete', {'id': id});

  Future<String> runSchedule(String id) async {
    final result = await _call('schedules/run', {'id': id});
    if (result['outcome'] == 'failed') throw Exception(result['error'] ?? '排程執行失敗');
    return result['outcome'] as String;
  }

  Future<List<CompanionActivity>> activity() async =>
      ((await _call('activity', {'limit': 100}))['activity'] as List? ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(CompanionActivity.new)
          .toList();

  /// Model IDs inferred by the bridge are suggestions, not capability guarantees.
  Future<List<String>> portraitModels(CompanionInfo saved) async {
    final preferred = <String>{if (saved.imageModel?.isNotEmpty == true) saved.imageModel!};
    if (saved.json['provider'] == null) return preferred.toList();
    try {
      final result = await _call('models', {
        'provider': saved.json['provider'], 'baseUrl': saved.baseUrl,
      });
      final suggestions = (result['imageModels'] as List? ?? const []).whereType<String>()
          .where((s) => s.trim().isNotEmpty && s.length <= 200);
      // New bridges rank exact provider routes centrally. Preserve the old
      // chat card's GPT Image preference when connected to an older bridge.
      if (!saved.supportsImageTool) {
        preferred.addAll(suggestions.where((s) => s.split('/').last.toLowerCase().startsWith('gpt-image')));
      }
      preferred.addAll(suggestions);
    } catch (_) {
      // A saved override still works when /models is unavailable.
    }
    return preferred.toList();
  }

  Future<String> generatePortrait({
    required String id,
    required String model,
    required String prompt,
    required String expectedBaseUrl,
    Map<String, dynamic>? review,
  }) async {
    final result = await _call('portrait/generate', {
      'id': id, 'model': model, 'prompt': prompt, 'expectedBaseUrl': expectedBaseUrl,
      'artReview': ?review,
    });
    return result['image'] as String;
  }

  /// A single billable 4×2 image, never eight separate requests.
  Future<String> generateAnimation({
    required String id,
    required String model,
    required String prompt,
    required String action,
    required CompanionInfo saved,
    Map<String, dynamic>? review,
  }) async {
    final result = await _call('animation/generate', {
      'id': id,
      'model': model,
      'prompt': prompt,
      'action': action,
      'expectedBaseUrl': saved.baseUrl,
      'expectedProvider': saved.json['provider'],
      'artReview': ?review,
      'approved': true,
    });
    if (result['columns'] != 4 || result['rows'] != 2 || result['action'] != action) {
      throw const FormatException('Invalid animation grid');
    }
    return result['image'] as String;
  }

  Future<void> cancelPortrait(String id) async {
    try {
      await _call('portrait/cancel', {'id': id});
    } catch (_) {
      // Closing the connection aborts the request on the bridge too.
    }
  }

  /// Bridge URL of a Codex pet's spritesheet or a saved static portrait.
  Uri petUri(String id) => client.httpUri('/api/companion/pet/${Uri.encodeComponent(id)}/sprite');
}
