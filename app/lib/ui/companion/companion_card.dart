import 'package:flutter/material.dart';

import '../../app_state.dart';
import '../common/app_theme.dart';
import 'pet_motion.dart';
import 'pet_sprite.dart';

/// The companion, pinned at the top of the chat list.
class CompanionCard extends StatelessWidget {
  const CompanionCard({super.key, required this.onOpen, this.compact = false, this.selected = false});
  final VoidCallback onOpen;
  final bool compact;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final client = state.client;
    final brief = client?.companion;
    if (brief == null || !brief.enabled) return const SizedBox.shrink();
    final home = state.companionHome;
    final controller = home == null ? null : state.hub?.peek(home);
    return ListenableBuilder(
      listenable: Listenable.merge([state.companion, state.sessions, controller, controller?.timeline]),
      builder: (context, _) {
        final info = state.companion?.info;
        final name = info?.name ?? brief.name;
        final petId = info == null ? brief.petId : info.petId;
        final summary = home == null ? null : state.sessions?.byId(home);
        final mood = controller != null && controller.attached
            ? activityMood(
                controller.timeline,
                pending: controller.pending.isNotEmpty,
                failed: controller.error != null,
              )
            : switch (summary?.state) {
                'failed' => PetMood.failed,
                'requires_action' => PetMood.waiting,
                _ when (summary?.pending ?? 0) > 0 => PetMood.waiting,
                'running' => PetMood.working,
                _ => PetMood.idle,
              };
        final waiting = mood == PetMood.waiting;
        final scheme = Theme.of(context).colorScheme;
        final subtitle = !brief.configured
            ? '點一下完成設定'
            : waiting
            ? '等你回覆'
            : mood == PetMood.failed
            ? '出了點問題'
            : mood != PetMood.idle
            ? '正在處理…'
            : '你的電腦夥伴：聊天、記事、提醒、操作電腦';
        return Padding(
          padding: EdgeInsets.fromLTRB(compact ? 8 : 12, 8, compact ? 8 : 12, 4),
          child: Material(
            color: selected ? scheme.secondaryContainer : scheme.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(CodeawRadii.lg),
            child: InkWell(
              borderRadius: BorderRadius.circular(CodeawRadii.lg),
              onTap: onOpen,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(10, 8, 14, 8),
                child: Row(
                  children: [
                    PetSprite(petId: petId, mood: mood, size: compact ? 40 : 48),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(name, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 15.5)),
                          const SizedBox(height: 2),
                          Text(
                            subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12.5, color: scheme.onSurfaceVariant),
                          ),
                        ],
                      ),
                    ),
                    if (waiting) Icon(Icons.circle, size: 9, color: scheme.primary),
                    if (!waiting) Icon(Icons.chevron_right_rounded, color: scheme.outline),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}
