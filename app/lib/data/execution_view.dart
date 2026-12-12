enum ExecutionView {
  minimal('精簡', '保留回覆、異動、警告與批准'),
  summary('摘要', '合併連續查閱，點按可展開'),
  detailed('詳細', '逐項顯示工具、思考與耗時');

  const ExecutionView(this.label, this.description);
  final String label;
  final String description;
}
