import 'bridge_client.dart';

class NativeConfigFile {
  const NativeConfigFile({
    required this.id,
    required this.label,
    required this.description,
    required this.path,
    required this.exists,
    required this.format,
    required this.category,
    required this.sensitive,
    this.structuredKind,
    this.content,
    this.revision,
    this.structured,
  });

  final String id;
  final String label;
  final String description;
  final String path;
  final bool exists;
  final String format;
  final String category;
  final bool sensitive;
  final String? structuredKind;
  final String? content;
  final String? revision;
  final Map<String, dynamic>? structured;

  factory NativeConfigFile.fromJson(Map<String, dynamic> j) => NativeConfigFile(
        id: '${j['id'] ?? ''}',
        label: '${j['label'] ?? j['id'] ?? ''}',
        description: '${j['description'] ?? ''}',
        path: '${j['path'] ?? ''}',
        exists: j['exists'] == true,
        format: '${j['format'] ?? 'text'}',
        category: '${j['category'] ?? 'config'}',
        sensitive: j['sensitive'] == true,
        structuredKind: j['structuredKind'] as String?,
        content: j['content'] as String?,
        revision: j['revision'] as String?,
        structured: (j['structured'] as Map?)?.cast<String, dynamic>(),
      );
}

class ConfiguredAgent {
  const ConfiguredAgent({
    required this.id,
    required this.name,
    required this.command,
    required this.args,
    required this.env,
    this.cwd,
    required this.enabled,
    required this.transport,
    required this.mcp,
    this.autoAccept,
    required this.status,
    this.version,
    this.error,
    this.managedRegistryId,
    this.managedVersion,
    required this.configFiles,
  });

  final String id;
  final String name;
  final String command;
  final List<String> args;
  final Map<String, String> env;
  final String? cwd;
  final bool enabled;
  final String transport;
  final bool mcp;
  final String? autoAccept;
  final String status;
  final String? version;
  final String? error;
  final String? managedRegistryId;
  final String? managedVersion;
  final List<NativeConfigFile> configFiles;

  bool get isManaged => managedRegistryId != null;

  factory ConfiguredAgent.fromJson(Map<String, dynamic> j) {
    final managed = j['managed'] as Map?;
    final rawEnv = j['env'] as Map?;
    return ConfiguredAgent(
      id: '${j['id'] ?? ''}',
      name: '${j['name'] ?? j['id'] ?? ''}',
      command: '${j['command'] ?? ''}',
      args: ((j['args'] as List?) ?? const []).map((e) => '$e').toList(),
      env: rawEnv == null
          ? const {}
          : {for (final e in rawEnv.entries) '${e.key}': '${e.value}'},
      cwd: j['cwd'] as String?,
      enabled: j['enabled'] != false,
      transport: '${j['transport'] ?? 'acp'}',
      mcp: j['mcp'] != false,
      autoAccept: j['autoAccept'] as String?,
      status: '${j['status'] ?? 'stopped'}',
      version: j['version'] as String?,
      error: j['error'] as String?,
      managedRegistryId: managed?['registryId'] as String?,
      managedVersion: managed?['version'] as String?,
      configFiles: ((j['configFiles'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => NativeConfigFile.fromJson(e.cast<String, dynamic>()))
          .toList(),
    );
  }
}

class CatalogAgent {
  const CatalogAgent({
    required this.id,
    required this.name,
    required this.version,
    required this.description,
    required this.configured,
    this.kind,
    required this.supported,
    required this.target,
    this.prerequisiteMissing,
  });

  final String id;
  final String name;
  final String version;
  final String description;
  final bool configured;
  final String? kind;
  final bool supported;
  final String target;
  final String? prerequisiteMissing;

  factory CatalogAgent.fromJson(Map<String, dynamic> j) => CatalogAgent(
        id: '${j['id'] ?? ''}',
        name: '${j['name'] ?? j['id'] ?? ''}',
        version: '${j['version'] ?? ''}',
        description: '${j['description'] ?? ''}',
        configured: j['configured'] == true,
        kind: j['kind'] as String?,
        supported: j['supported'] == true,
        target: '${j['target'] ?? ''}',
        prerequisiteMissing: j['prerequisiteMissing'] as String?,
      );
}

class AgentInstallStatus {
  const AgentInstallStatus({
    required this.state,
    required this.message,
    this.agentId,
    this.name,
    this.version,
  });

  final String state;
  final String message;
  final String? agentId;
  final String? name;
  final String? version;

  bool get installing => state == 'installing';

  factory AgentInstallStatus.fromJson(Map<String, dynamic> j) =>
      AgentInstallStatus(
        state: '${j['state'] ?? 'idle'}',
        message: '${j['message'] ?? ''}',
        agentId: j['agentId'] as String?,
        name: j['name'] as String?,
        version: j['version'] as String?,
      );
}

class AgentPlatformInfo {
  const AgentPlatformInfo({
    required this.os,
    required this.arch,
    required this.target,
    required this.termux,
    required this.npmAvailable,
    required this.uvAvailable,
  });

  final String os;
  final String arch;
  final String target;
  final bool termux;
  final bool npmAvailable;
  final bool uvAvailable;

  factory AgentPlatformInfo.fromJson(Map<String, dynamic> j) =>
      AgentPlatformInfo(
        os: '${j['os'] ?? ''}',
        arch: '${j['arch'] ?? ''}',
        target: '${j['target'] ?? ''}',
        termux: j['termux'] == true,
        npmAvailable: j['npmAvailable'] == true,
        uvAvailable: j['uvAvailable'] == true,
      );
}

class AgentManageSnapshot {
  const AgentManageSnapshot({
    required this.agents,
    required this.bridgeConfigFiles,
    required this.installer,
    required this.platform,
  });

  final List<ConfiguredAgent> agents;
  final List<NativeConfigFile> bridgeConfigFiles;
  final AgentInstallStatus installer;
  final AgentPlatformInfo platform;

  factory AgentManageSnapshot.fromJson(Map<String, dynamic> j) =>
      AgentManageSnapshot(
        agents: ((j['agents'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => ConfiguredAgent.fromJson(e.cast<String, dynamic>()))
            .toList(),
        bridgeConfigFiles: ((j['bridgeConfigFiles'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => NativeConfigFile.fromJson(e.cast<String, dynamic>()))
            .toList(),
        installer: AgentInstallStatus.fromJson(
          (j['installer'] as Map?)?.cast<String, dynamic>() ?? const {},
        ),
        platform: AgentPlatformInfo.fromJson(
          (j['platform'] as Map?)?.cast<String, dynamic>() ?? const {},
        ),
      );
}

class TermuxPackageInfo {
  const TermuxPackageInfo({
    required this.id,
    required this.label,
    required this.description,
    required this.installed,
  });

  final String id;
  final String label;
  final String description;
  final bool installed;

  factory TermuxPackageInfo.fromJson(Map<String, dynamic> j) =>
      TermuxPackageInfo(
        id: '${j['id'] ?? ''}',
        label: '${j['label'] ?? j['id'] ?? ''}',
        description: '${j['description'] ?? ''}',
        installed: j['installed'] == true,
      );
}

class TermuxStatus {
  const TermuxStatus({
    required this.prefix,
    required this.home,
    required this.nodeVersion,
    required this.tools,
    required this.packages,
    required this.serviceName,
    required this.serviceDir,
    required this.svAvailable,
    required this.serviceInstalled,
    required this.serviceRunning,
    required this.serviceStatusText,
    required this.bootInstalled,
    required this.bootPath,
    required this.wakeLockSupported,
    required this.wakeLockHeld,
    required this.tmuxAvailable,
    required this.tmuxEnabled,
  });

  final String prefix;
  final String home;
  final String nodeVersion;
  final Map<String, bool> tools;
  final List<TermuxPackageInfo> packages;
  final String serviceName;
  final String serviceDir;
  final bool svAvailable;
  final bool serviceInstalled;
  final bool serviceRunning;
  final String serviceStatusText;
  final bool bootInstalled;
  final String bootPath;
  final bool wakeLockSupported;
  final bool wakeLockHeld;
  final bool tmuxAvailable;
  final bool tmuxEnabled;

  factory TermuxStatus.fromJson(Map<String, dynamic> j) {
    final svc = (j['service'] as Map?)?.cast<String, dynamic>() ?? const {};
    final boot = (j['boot'] as Map?)?.cast<String, dynamic>() ?? const {};
    final wake = (j['wakeLock'] as Map?)?.cast<String, dynamic>() ?? const {};
    final tmux = (j['tmux'] as Map?)?.cast<String, dynamic>() ?? const {};
    final rawTools = (j['tools'] as Map?) ?? const {};
    return TermuxStatus(
      prefix: '${j['prefix'] ?? ''}',
      home: '${j['home'] ?? ''}',
      nodeVersion: '${j['nodeVersion'] ?? ''}',
      tools: {for (final e in rawTools.entries) '${e.key}': e.value == true},
      packages: ((j['packages'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => TermuxPackageInfo.fromJson(e.cast<String, dynamic>()))
          .toList(),
      serviceName: '${svc['name'] ?? ''}',
      serviceDir: '${svc['dir'] ?? ''}',
      svAvailable: svc['svAvailable'] == true,
      serviceInstalled: svc['installed'] == true,
      serviceRunning: svc['running'] == true,
      serviceStatusText: '${svc['statusText'] ?? ''}',
      bootInstalled: boot['installed'] == true,
      bootPath: '${boot['path'] ?? ''}',
      wakeLockSupported: wake['supported'] == true,
      wakeLockHeld: wake['held'] == true,
      tmuxAvailable: tmux['available'] == true,
      tmuxEnabled: tmux['enabled'] == true,
    );
  }
}

/// RPC wrapper for in-app Agent Installer, Native Configurer, and Termux controls.
class AgentAdminApi {
  AgentAdminApi(this.client);
  final BridgeClient client;

  Future<Map<String, dynamic>> _req(
    String method, [
    Map<String, dynamic> params = const {},
  ]) async {
    final res = await client.request(method, params);
    return (res as Map?)?.cast<String, dynamic>() ?? const {};
  }

  Future<AgentManageSnapshot> list() async =>
      AgentManageSnapshot.fromJson(await _req('_codeaw/agents/manage/list'));

  Future<({List<CatalogAgent> agents, AgentPlatformInfo platform})> catalog({
    bool refresh = false,
  }) async {
    final res = await _req('_codeaw/agents/manage/catalog', {'refresh': refresh});
    return (
      agents: ((res['agents'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => CatalogAgent.fromJson(e.cast<String, dynamic>()))
          .toList(),
      platform: AgentPlatformInfo.fromJson(
        (res['platform'] as Map?)?.cast<String, dynamic>() ?? const {},
      ),
    );
  }

  Future<AgentInstallStatus> install(String id) async =>
      AgentInstallStatus.fromJson(
        await _req('_codeaw/agents/manage/install', {'id': id}),
      );

  Future<AgentInstallStatus> installCustomNpm({
    required String id,
    required String name,
    required String packageSpec,
    List<String> args = const [],
    Map<String, String> env = const {},
  }) async => AgentInstallStatus.fromJson(
    await _req('_codeaw/agents/manage/install_npm', {
      'id': id,
      'name': name,
      'package': packageSpec,
      'args': args,
      'env': env,
    }),
  );

  Future<AgentInstallStatus> installStatus() async =>
      AgentInstallStatus.fromJson(
        await _req('_codeaw/agents/manage/install_status'),
      );

  Future<Map<String, dynamic>> detectLocal() =>
      _req('_codeaw/agents/manage/detect');

  Future<AgentManageSnapshot> upsertAgent(Map<String, dynamic> agent) async =>
      AgentManageSnapshot.fromJson(
        await _req('_codeaw/agents/manage/upsert', {'agent': agent}),
      );

  Future<AgentManageSnapshot> removeAgent(
    String id, {
    bool uninstallManaged = false,
  }) async => AgentManageSnapshot.fromJson(
    await _req('_codeaw/agents/manage/remove', {
      'id': id,
      'uninstallManaged': uninstallManaged,
    }),
  );

  Future<AgentManageSnapshot> apply() async =>
      AgentManageSnapshot.fromJson(await _req('_codeaw/agents/manage/apply'));

  Future<void> restartAgent(String id) =>
      _req('_codeaw/agents/restart', {'agentId': id});

  Future<List<NativeConfigFile>> listConfigFiles(String agentId) async {
    final res = await _req('_codeaw/agents/config/files', {'agentId': agentId});
    return ((res['files'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => NativeConfigFile.fromJson(e.cast<String, dynamic>()))
        .toList();
  }

  Future<NativeConfigFile> readConfigFile(String agentId, String fileId) async =>
      NativeConfigFile.fromJson(
        await _req('_codeaw/agents/config/read', {
          'agentId': agentId,
          'fileId': fileId,
        }),
      );

  Future<({String path, String revision, Map<String, dynamic>? structured})>
  writeConfigFile(
    String agentId,
    String fileId,
    String content, {
    String? expectedRevision,
  }) async {
    final res = await _req('_codeaw/agents/config/write', {
      'agentId': agentId,
      'fileId': fileId,
      'content': content,
      'expectedRevision': ?expectedRevision,
    });
    return (
      path: '${res['path'] ?? ''}',
      revision: '${res['revision'] ?? ''}',
      structured: (res['structured'] as Map?)?.cast<String, dynamic>(),
    );
  }

  Future<
    ({
      String path,
      String content,
      String revision,
      Map<String, dynamic>? structured,
    })
  >
  patchStructuredConfig(
    String agentId,
    String fileId,
    Map<String, dynamic> patch, {
    String? expectedRevision,
  }) async {
    final res = await _req('_codeaw/agents/config/patch', {
      'agentId': agentId,
      'fileId': fileId,
      'patch': patch,
      'expectedRevision': ?expectedRevision,
    });
    return (
      path: '${res['path'] ?? ''}',
      content: '${res['content'] ?? ''}',
      revision: '${res['revision'] ?? ''}',
      structured: (res['structured'] as Map?)?.cast<String, dynamic>(),
    );
  }

  Future<TermuxStatus> termuxStatus() async =>
      TermuxStatus.fromJson(await _req('_codeaw/termux/status'));

  Future<({bool ok, String output, TermuxStatus status})> termuxService(
    String action,
  ) async {
    final res = await _req('_codeaw/termux/service', {'action': action});
    return (
      ok: res['ok'] == true,
      output: '${res['output'] ?? ''}',
      status: TermuxStatus.fromJson(
        (res['status'] as Map?)?.cast<String, dynamic>() ?? const {},
      ),
    );
  }

  Future<TermuxStatus> termuxWakeLock(bool enabled) async {
    final res = await _req('_codeaw/termux/wakelock', {'enabled': enabled});
    return TermuxStatus.fromJson(
      (res['status'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
  }

  Future<TermuxStatus> termuxAutostart(bool enabled) async {
    final res = await _req('_codeaw/termux/autostart', {'enabled': enabled});
    return TermuxStatus.fromJson(
      (res['status'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
  }

  Future<TermuxStatus> termuxTmux(bool enabled) async {
    final res = await _req('_codeaw/termux/tmux', {'enabled': enabled});
    return TermuxStatus.fromJson(
      (res['status'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
  }

  Future<({String output, TermuxStatus status})> termuxInstallPackage(
    String pkg,
  ) async {
    final res = await _req('_codeaw/termux/pkg_install', {'package': pkg});
    return (
      output: '${res['output'] ?? ''}',
      status: TermuxStatus.fromJson(
        (res['status'] as Map?)?.cast<String, dynamic>() ?? const {},
      ),
    );
  }
}
