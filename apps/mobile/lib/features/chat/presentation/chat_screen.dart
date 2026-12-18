import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/core/error/load_failure.dart';
import 'package:cashdeck/core/theme/app_spacing.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/widgets/layout/cd_list_row.dart';
import 'package:cashdeck/core/widgets/states/cd_empty_state.dart';
import 'package:cashdeck/core/widgets/states/cd_error_state.dart';
import 'package:cashdeck/core/widgets/states/cd_skeleton.dart';
import 'package:cashdeck/features/chat/domain/chat.dart';
import 'package:cashdeck/features/chat/presentation/chat_controller.dart';
import 'package:cashdeck/features/entities/presentation/entity_switcher.dart';
import 'package:cashdeck/l10n/generated/app_localizations.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_symbols_icons/symbols.dart';

/// The conversations with the assistant; a new one reads the entity the
/// switcher shows.
class ChatScreen extends ConsumerWidget {
  const new({super.key});

  static const newThreadKey = Key('chat-new-thread');

  /// The way out when an alert made this the first screen.
  static const homeKey = Key('chat-home');

  static Key threadKey(String id) => Key('chat-thread-$id');

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final threads = ref.watch(chatThreadsControllerProvider);
    return Scaffold(
      appBar: AppBar(
        leading: ModalRoute.canPopOf(context) ?? false
            ? null
            : IconButton(
                key: homeKey,
                tooltip: l10n.tabHome,
                onPressed: () => context.go(AppRoutes.home),
                icon: const Icon(Symbols.home_rounded),
              ),
        title: Text(l10n.chatTitle),
      ),
      floatingActionButton: FloatingActionButton.extended(
        key: ChatScreen.newThreadKey,
        onPressed: () => context.push(AppRoutes.chatNew),
        icon: const Icon(Symbols.add_comment_rounded),
        label: Text(l10n.chatNewThread),
      ),
      body: Column(
        children: [
          const EntitySwitcher(),
          const SizedBox(height: AppSpacing.sm),
          Expanded(
            child: switch (threads) {
              AsyncData(:final value) when value.isEmpty => CdEmptyState(
                icon: Symbols.forum_rounded,
                title: l10n.chatEmptyTitle,
                message: l10n.chatEmptyMessage,
              ),
              AsyncData(:final value) => ListView(
                padding: const EdgeInsets.only(bottom: 96),
                children: [
                  for (final thread in value) _ThreadRow(thread: thread),
                ],
              ),
              AsyncError(:final error) => CdErrorState(
                failure: failureOf(error),
                onRetry: () => ref.invalidate(chatThreadsControllerProvider),
              ),
              _ => const CdSkeleton(),
            },
          ),
        ],
      ),
    );
  }
}

class _ThreadRow extends StatelessWidget {
  const new({required this.thread});

  final ChatThread thread;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final day = CalendarDate.brazilToday(thread.updatedAt);
    return CdListRow(
      key: ChatScreen.threadKey(thread.id),
      leading: EntityScopeBadge(scope: thread.scope),
      title: thread.title ?? l10n.chatUntitledThread,
      subtitle: l10n.chatThreadSubtitle(
        entityScopeLabel(l10n, thread.scope),
        day.dayMonth,
        brazilTime(thread.updatedAt),
      ),
      chevron: true,
      onTap: () => context.go(AppRoutes.chatThread(thread.id)),
    );
  }
}
