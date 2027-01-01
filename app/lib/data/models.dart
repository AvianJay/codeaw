/// Thin, tolerant views over the JSON the bridge sends. Unknown fields are ignored.
library;

import 'package:path/path.dart' as p;

final _leadingSlashWindowsDrive = RegExp(r'^/([a-zA-Z]):([\\/].*)$');
final _windowsAbsolutePath = RegExp(r'^[a-zA-Z]:[\\/]|^\\\\');
final _leadingSlashToolTitle = RegExp(
  r'^((?:File|Read|Edit|Write|Delete|View|Create|Update|List|Search|Find|Open|Directory|Folder)\s+)?(/[a-zA-Z]:[\\/].*)$',
);

/// Strips a URL-style leading slash before a Windows drive letter (such as
/// `/D:/proj/codeaw` emitted by Antigravity ACP) into a native Windows path.
String normalizeBridgePath(String path) {
  final match = _leadingSlashWindowsDrive.firstMatch(path);
  if (match == null) return path;
  return p.windows.normalize('${match.group(1)!.toUpperCase()}:${match.group(2)!}');
}

/// Case- and separator-insensitive key for deduplicating bridge folder paths.
String bridgePathKey(String path) {
  final normalized = normalizeBridgePath(path);
  if (_windowsAbsolutePath.hasMatch(normalized)) {
    final win = p.windows.normalize(normalized);
    final trimmed = win.length > 3 ? win.replaceAll(RegExp(r'\\+$'), '') : win;
    return trimmed.toLowerCase();
  }
  return normalized.length > 1
      ? normalized.replaceAll(RegExp(r'/+$'), '')
      : normalized;
}

/// Normalizes a leading-slash Windows drive path inside a non-shell tool title.
String normalizeToolTitlePath(String title, {String? kind}) {
  if (kind == 'execute') return title;
  final match = _leadingSlashToolTitle.firstMatch(title);
  if (match == null) return title;
  return '${match.group(1) ?? ''}${normalizeBridgePath(match.group(2)!)}';
}

class AgentInfo {
  AgentInfo({required this.id, required this.name, required this.status, this.error, this.steering = false, this.image = false, this.version});

  final String id;
  final String name;
  final String status;
  final String? error;
  final bool steering;
  final bool image;
  final String? version;

  factory AgentInfo.fromJson(Map<String, dynamic> j) {
    final caps = j['capabilities'] as Map<String, dynamic>?;
    final prompt = caps?['promptCapabilities'] as Map<String, dynamic>?;
    final info = j['agentInfo'] as Map<String, dynamic>?;
    return AgentInfo(
      id: j['id'] as String,
      name: j['name'] as String? ?? j['id'] as String,
      status: j['status'] as String? ?? 'stopped',
      error: j['error'] as String?,
      steering: j['steering'] == true,
      image: prompt?['image'] == true,
      version: info?['version'] as String?,
    );
  }
}

class SessionSummary {
  SessionSummary({
    required this.id,
    required this.agentId,
    required this.cwd,
    this.title,
    this.updatedAt,
    this.state = 'idle',
    this.pending = 0,
    this.queued = 0,
    this.questions = 0,
    this.known = false,
    this.projectless = false,
    this.desktopSync = false,
  });

  final String id;
  final String agentId;
  final String cwd;
  final bool projectless;
  final bool desktopSync;
  String? title;
  DateTime? updatedAt;
  String state;
  int pending;
  int queued;

  /// Background questions waiting for an answer; the chat itself may be idle.
  int questions;
  bool known;

  factory SessionSummary.fromJson(Map<String, dynamic> j) {
    final m = (j['_meta'] as Map?)?['codeaw'] as Map? ?? const {};
    final id = j['sessionId'] as String;
    return SessionSummary(
      id: id,
      agentId: m['agentId'] as String? ?? id.split(':').first,
      cwd: normalizeBridgePath(j['cwd'] as String? ?? ''),
      title: j['title'] as String?,
      updatedAt: DateTime.tryParse(j['updatedAt'] as String? ?? ''),
      state: m['state'] as String? ?? 'idle',
      pending: (m['pending'] as num?)?.toInt() ?? 0,
      queued: (m['queued'] as num?)?.toInt() ?? 0,
      questions: (m['questions'] as num?)?.toInt() ?? 0,
      known: m['known'] == true,
      projectless: m['projectless'] == true,
      desktopSync: m['connection'] == 'desktop',
    );
  }

  String get displayLocation => projectless ? '無專案' : folderName(cwd);
  String get displayTitle => (title?.trim().isNotEmpty ?? false) ? title!.trim() : displayLocation;
}

String folderName(String path) {
  final parts = path.split(RegExp(r'[\\/]')).where((p) => p.isNotEmpty).toList();
  return parts.isEmpty ? path : parts.last;
}

class ConfigValue {
  ConfigValue(this.value, this.name, this.description, this.group);
  final String value;
  final String name;
  final String? description;
  final String? group;
}

/// A session config option (`select` or `boolean`), see ACP "Session Config Options".
class ConfigOption {
  ConfigOption(this.json);
  final Map<String, dynamic> json;

  String get id => json['id'] as String;
  String get name => json['name'] as String? ?? id;
  String? get description => json['description'] as String?;
  String? get category => json['category'] as String?;
  String get type => json['type'] as String? ?? 'select';
  Object? get currentValue => json['currentValue'];

  List<ConfigValue> get values {
    final out = <ConfigValue>[];
    for (final o in (json['options'] as List? ?? const [])) {
      if (o is! Map) continue;
      if (o['options'] is List) {
        for (final v in o['options'] as List) {
          if (v is Map) out.add(ConfigValue('${v['value']}', '${v['name'] ?? v['value']}', v['description'] as String?, o['name'] as String?));
        }
      } else {
        out.add(ConfigValue('${o['value']}', '${o['name'] ?? o['value']}', o['description'] as String?, null));
      }
    }
    return out;
  }

  String get currentLabel {
    if (type == 'boolean') return currentValue == true ? '開' : '關';
    for (final v in values) {
      if (v.value == currentValue) return v.name;
    }
    return '$currentValue';
  }
}

/// A file the bridge stored for an agent to read (`POST /api/uploads`).
class UploadedFile {
  const UploadedFile({required this.path, required this.uri, required this.name, required this.size, this.mimeType});

  factory UploadedFile.fromJson(Map<String, dynamic> j) => UploadedFile(
        path: '${j['path']}',
        uri: '${j['uri']}',
        name: '${j['name']}',
        size: (j['size'] as num?)?.toInt() ?? 0,
        mimeType: j['mimeType'] as String?,
      );

  final String path;
  final String uri;
  final String name;
  final int size;
  final String? mimeType;

  /// Agents read the file themselves, so any type works.
  Map<String, dynamic> get block => {'type': 'resource_link', 'name': name, 'uri': uri, 'size': size, 'mimeType': ?mimeType};
}

class UploadException implements Exception {
  const UploadException(this.message);
  final String message;

  @override
  String toString() => message;
}

/// Bridge-side permission auto-accept levels (evaluated on the bridge even while
/// no device is connected).
enum AutoAcceptMode {
  off('off', '手動批准', '手動', '每次權限請求都由你確認'),
  edits('edits', '讀寫與檔案', '讀寫', '自動接受讀取、搜尋與編輯檔案，指令與刪除仍詢問'),
  tools('tools', '所有工具', '工具', '自動接受所有工具請求，切換模式與計畫審核仍詢問'),
  all('all', '全部接受', '全部', '自動接受所有 Agent 權限請求，含跨資料夾與變更對話設定。提問與委派審批授權仍需確認');

  const AutoAcceptMode(this.id, this.label, this.shortLabel, this.description);
  final String id;
  final String label;
  final String shortLabel;
  final String description;

  static AutoAcceptMode? parse(Object? value) {
    if (value is! String) return null;
    for (final mode in values) {
      if (mode.id == value) return mode;
    }
    return null;
  }
}

/// Bridge-wide global and per-agent auto-accept defaults.
class AutoAcceptConfig {
  const AutoAcceptConfig({
    this.defaultMode = AutoAcceptMode.off,
    this.agents = const {},
  });

  final AutoAcceptMode defaultMode;
  final Map<String, AutoAcceptMode> agents;

  AutoAcceptMode forAgent(String agentId) => agents[agentId] ?? defaultMode;

  static AutoAcceptConfig? fromJson(Object? value) {
    if (value is! Map) return null;
    final def = AutoAcceptMode.parse(value['default']) ?? AutoAcceptMode.off;
    final agents = <String, AutoAcceptMode>{};
    final rawAgents = value['agents'];
    if (rawAgents is Map) {
      for (final entry in rawAgents.entries) {
        final mode = AutoAcceptMode.parse(entry.value);
        if (entry.key is String && mode != null) {
          agents[entry.key as String] = mode;
        }
      }
    }
    return AutoAcceptConfig(defaultMode: def, agents: Map.unmodifiable(agents));
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    if (other is! AutoAcceptConfig || other.defaultMode != defaultMode) {
      return false;
    }
    if (other.agents.length != agents.length) return false;
    for (final entry in agents.entries) {
      if (other.agents[entry.key] != entry.value) return false;
    }
    return true;
  }

  @override
  int get hashCode => Object.hash(
    defaultMode,
    Object.hashAllUnordered(
      agents.entries.map((e) => Object.hash(e.key, e.value)),
    ),
  );
}

/// Plain text of an ACP content block, for previews and copy.
String blockText(Map<String, dynamic> block) {
  switch (block['type']) {
    case 'text':
      return block['text'] as String? ?? '';
    case 'resource':
      final r = block['resource'] as Map?;
      return r?['text'] as String? ?? r?['uri'] as String? ?? '';
    case 'resource_link':
      return block['name'] as String? ?? block['uri'] as String? ?? '';
    default:
      return '';
  }
}
