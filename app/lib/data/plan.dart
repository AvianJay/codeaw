/// Normalized checklist entries shared by ACP `plan` updates and checklist tool calls
/// (`update_steps`, `update_plan`, `TodoWrite`).
library;

import 'subagent.dart';

enum PlanStepStatus { pending, inProgress, completed, skipped, failed }

PlanStepStatus planStepStatusOf(Object? value) => switch (value) {
  'done' || 'completed' => PlanStepStatus.completed,
  'in_progress' || 'inProgress' => PlanStepStatus.inProgress,
  'skipped' => PlanStepStatus.skipped,
  'failed' => PlanStepStatus.failed,
  _ => PlanStepStatus.pending,
};

class PlanStep {
  const PlanStep({required this.title, required this.status, this.priority});

  final String title;
  final PlanStepStatus status;
  final String? priority;

  bool get isCompleted => status == PlanStepStatus.completed;
  bool get isInProgress => status == PlanStepStatus.inProgress;
  bool get isSkipped => status == PlanStepStatus.skipped;
  bool get isFailed => status == PlanStepStatus.failed;
  bool get isDoneOrSkipped => isCompleted || isSkipped;

  String get statusLabel => switch (status) {
    PlanStepStatus.completed => '已完成',
    PlanStepStatus.inProgress => '進行中',
    PlanStepStatus.skipped => '已略過',
    PlanStepStatus.failed => '失敗',
    PlanStepStatus.pending => '待處理',
  };

  /// Standard ACP `PlanEntryStatus` string (also consumed by Android Live Updates).
  String get acpStatus => switch (status) {
    PlanStepStatus.completed || PlanStepStatus.skipped => 'completed',
    PlanStepStatus.inProgress => 'in_progress',
    PlanStepStatus.pending || PlanStepStatus.failed => 'pending',
  };

  Map<String, dynamic> toPlanEntry() => {
    'content': title,
    'status': acpStatus,
    'priority': priority ?? 'medium',
    if (status == PlanStepStatus.skipped || status == PlanStepStatus.failed)
      '_meta': {
        'codeaw': {'status': status.name},
      },
  };

  static PlanStep? fromMap(Object? value) {
    final map = objectMap(value);
    if (map.isEmpty) return null;
    final title = nonEmptyString(map['content']) ?? nonEmptyString(map['title']) ?? nonEmptyString(map['step']);
    if (title == null) return null;
    final extraStatus = objectMap(objectMap(map['_meta'])['codeaw'])['status'];
    final status = planStepStatusOf(nonEmptyString(extraStatus) ?? map['status']);
    final priority = nonEmptyString(map['priority']);
    return PlanStep(title: title, status: status, priority: priority);
  }
}

class PlanChecklist {
  const PlanChecklist(this.steps);

  final List<PlanStep> steps;

  bool get isEmpty => steps.isEmpty;
  bool get isNotEmpty => steps.isNotEmpty;
  int get total => steps.length;
  int get completed => steps.where((s) => s.isCompleted).length;
  int get skipped => steps.where((s) => s.isSkipped).length;
  int get failed => steps.where((s) => s.isFailed).length;
  List<PlanStep> get inProgress => [for (final s in steps) if (s.isInProgress) s];
  bool get allFinished => steps.isNotEmpty && steps.every((s) => s.isDoneOrSkipped);

  /// Concise one-line status for collapsed headers and progress rows.
  String? get summary {
    final active = inProgress;
    if (active.isNotEmpty) {
      return active.length == 1 ? active.first.title : '${active.first.title}（+${active.length - 1}）';
    }
    final firstFailed = steps.where((s) => s.isFailed).firstOrNull;
    if (firstFailed != null) return firstFailed.title;
    if (allFinished) return skipped > 0 ? '已完成（略過 $skipped 項）' : '全部完成';
    return null;
  }

  String get progressLabel => '$completed/$total';

  static String? _toolListKey({String? name, String? title, Object? metadata}) {
    final claudeName = nonEmptyString(objectMap(objectMap(metadata)['claudeCode'])['toolName']);
    final explicitName = claudeName ?? nonEmptyString(name);
    var candidate = explicitName ?? nonEmptyString(title);
    if (candidate == null) return null;
    // Antigravity ACP titles the call "Run update_steps" while setting name "update_steps".
    if (explicitName == null) {
      candidate = candidate.replaceFirst(RegExp(r'^run\s+', caseSensitive: false), '');
    }
    final normalized = candidate.split(RegExp(r'[.:/]')).last.replaceAll(RegExp(r'[_-]'), '').toLowerCase();
    return switch (normalized) {
      'updatesteps' => 'steps',
      'updateplan' => 'plan',
      'todowrite' => 'todos',
      _ => null,
    };
  }

  static bool isChecklistTool({String? name, String? title, Object? metadata}) =>
      _toolListKey(name: name, title: title, metadata: metadata) != null;

  static PlanChecklist fromPlanEntries(List<Map<String, dynamic>>? entries) {
    if (entries == null || entries.isEmpty) return const PlanChecklist([]);
    return PlanChecklist([for (final entry in entries) ?PlanStep.fromMap(entry)]);
  }

  static PlanChecklist? fromTool({String? name, String? title, Object? input, Object? metadata}) {
    final key = _toolListKey(name: name, title: title, metadata: metadata);
    if (key == null) return null;
    final raw = objectMap(input);
    final list = raw[key] ?? raw['steps'] ?? raw['plan'] ?? raw['todos'];
    if (list is! List) return null;
    final steps = [for (final item in list) ?PlanStep.fromMap(item)];
    return steps.isEmpty ? null : PlanChecklist(steps);
  }
}
