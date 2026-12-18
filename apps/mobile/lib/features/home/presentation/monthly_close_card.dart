import 'package:cashdeck/core/error/load_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/money/money_format.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/theme/app_palette.dart';
import 'package:cashdeck/core/theme/app_spacing.dart';
import 'package:cashdeck/core/theme/app_text_styles.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/widgets/buttons/cd_button.dart';
import 'package:cashdeck/core/widgets/feedback/cd_toast.dart';
import 'package:cashdeck/core/widgets/inputs/cd_currency_input.dart';
import 'package:cashdeck/core/widgets/insights/cd_insight_card.dart';
import 'package:cashdeck/core/widgets/layout/cd_bottom_sheet.dart';
import 'package:cashdeck/core/widgets/layout/cd_list_row.dart';
import 'package:cashdeck/core/widgets/layout/cd_options_sheet.dart';
import 'package:cashdeck/core/widgets/money/cd_amount.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/home_labels.dart';
import 'package:cashdeck/features/investments/presentation/investment_performance.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:cashdeck/features/transactions/domain/transaction.dart';
import 'package:cashdeck/features/transactions/transactions_providers.dart';
import 'package:cashdeck/l10n/generated/app_localizations.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

final FutureProvider<MonthlyClose> monthlyCloseProvider =
    FutureProvider.autoDispose<MonthlyClose>(
      (ref) async => (await ref.watch(loadMonthlyCloseProvider)()).orThrow,
      retry: noRetry,
    );

// Every account, since the company home scope hides the personal ones.
final FutureProvider<List<TransactionAccount>> _accountsProvider =
    FutureProvider.autoDispose<List<TransactionAccount>>(
      (ref) async => (await ref.watch(listTransactionAccountsProvider)(
        EntityScope.consolidated,
      )).orThrow,
      retry: noRetry,
    );

const Set<AccountType> _cashTypes = {
  AccountType.checking,
  AccountType.savings,
  AccountType.wallet,
};

List<TransactionAccount> _cashOf(
  List<TransactionAccount> accounts,
  EntityKind owner,
) {
  final cash = [
    for (final account in accounts)
      if (account.owner == owner &&
          account.balance.currency == 'BRL' &&
          _cashTypes.contains(account.type))
        account,
  ];
  return [
    ...cash.where((account) => !account.isReserve),
    ...cash.where((account) => account.isReserve),
  ];
}

/// Last month's close: what stays in the company, then the pro-labore and
/// only after it the profit, each recorded as its own transfer.
class MonthlyCloseCard extends ConsumerWidget {
  const new({super.key});

  static const cardKey = Key('monthly-close');
  static const retryKey = Key('monthly-close-retry');
  static const amountKey = Key('monthly-close-amount');
  static const submitKey = Key('monthly-close-submit');
  static Key actionKey(TransferKind kind) => Key('monthly-close-${kind.name}');

  Future<void> _record(BuildContext context, WidgetRef ref, CloseStep step) =>
      showCdBottomSheet<void>(
        context,
        title: AppLocalizations.of(context).closeRecord,
        builder: (_) => _RecordSheet(
          step: step,
          onDone: (result) => _recorded(context, ref, result),
        ),
      );

  // Runs even when the sheet was dragged away mid request, since the server
  // may already hold the transfer.
  Future<void> _recorded(
    BuildContext context,
    WidgetRef ref,
    Result<TransferDetail> result,
  ) async {
    if (!context.mounted) return;
    if (result is Ok) ref.invalidate(monthlyCloseProvider);
    await showOutcomeToast(context, switch (result) {
      Err(:final failure) => failure,
      Ok() => null,
    }, success: AppLocalizations.of(context).closeRecorded);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final close = ref.watch(monthlyCloseProvider);
    return CdInsightCard(
      key: cardKey,
      title: l10n.closeTitle,
      child: switch (close) {
        AsyncData(:final value) => _Plan(
          close: value,
          onRecord: (step) => _record(context, ref, step),
        ),
        AsyncError() => PerformanceFailed(
          retryKey: retryKey,
          onRetry: () => ref.invalidate(monthlyCloseProvider),
        ),
        _ => const PerformancePending(height: 160),
      },
    );
  }
}

class _Plan extends StatelessWidget {
  const new({required this.close, required this.onRecord});

  final MonthlyClose close;
  final ValueChanged<CloseStep> onRecord;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final muted = AppTextStyles.bodyMd.copyWith(
      color: context.palette.onSurfaceVariant,
    );
    final competence = close.competence;
    final profit = close.distribution;
    final profitNote = switch (close) {
      MonthlyClose(revenueMissing: true) => l10n.closeProfitUnknown(
        monthName(context, CalendarDate(competence.year, competence.month, 1)),
      ),
      MonthlyClose(distributionLocked: true) => l10n.closeProfitAfter,
      _ => null,
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          l10n.closeCompetence(
            monthName(
              context,
              CalendarDate(competence.year, competence.month, 1),
            ),
            competence.year,
          ),
          style: muted,
        ),
        const SizedBox(height: AppSpacing.sm),
        _Line(label: l10n.closeCash, amount: close.cash),
        _Line(label: l10n.closeReserve, amount: close.reserve),
        _Line(label: l10n.closePending, amount: close.pending),
        const Divider(height: AppSpacing.lg),
        _Step(
          label: l10n.closeStepProLabore,
          step: close.proLabore,
          onRecord: onRecord,
        ),
        const SizedBox(height: AppSpacing.md),
        _Step(
          label: l10n.closeStepProfit,
          step: profit,
          note: profitNote,
          onRecord: close.distributionLocked ? null : onRecord,
        ),
      ],
    );
  }
}

class _Line extends StatelessWidget {
  const new({required this.label, required this.amount});

  final String label;
  final Money amount;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: AppSpacing.xxs),
    child: Row(
      children: [
        Expanded(child: Text(label, style: AppTextStyles.bodyMd)),
        CdPrivateText(
          (hide) => MoneyFormat.format(amount, hide: hide),
          style: AppTextStyles.bodyMd,
        ),
      ],
    ),
  );
}

class _Step extends StatelessWidget {
  const new({
    required this.label,
    required this.step,
    required this.onRecord,
    this.note,
  });

  final String label;
  final CloseStep step;
  final String? note;

  /// Null while an earlier step still has money to send.
  final ValueChanged<CloseStep>? onRecord;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final muted = AppTextStyles.bodyMd.copyWith(
      color: context.palette.onSurfaceVariant,
    );
    final strong = AppTextStyles.bodyMd.copyWith(fontWeight: FontWeight.w600);
    final left = step.left;
    final open = left != null && left.cents > 0;
    final record = onRecord;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(child: Text(label, style: strong)),
            if (step.amount case final amount?)
              CdPrivateText(
                (hide) => MoneyFormat.format(amount, hide: hide),
                style: strong,
              ),
          ],
        ),
        CdPrivateText((hide) {
          final parts = [
            if (step.recorded.cents > 0)
              l10n.closeSent(MoneyFormat.format(step.recorded, hide: hide)),
            if (open) l10n.closeLeft(MoneyFormat.format(left, hide: hide)),
            ?note,
          ];
          return parts.join(' · ');
        }, style: muted),
        if (open && record != null) ...[
          const SizedBox(height: AppSpacing.xs),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: CdButton.tonal(
              key: MonthlyCloseCard.actionKey(step.kind),
              label: l10n.closeRecord,
              dense: true,
              onPressed: () => record(step),
            ),
          ),
        ],
      ],
    );
  }
}

/// Amount and accounts of a transfer already made in the bank; hands the
/// server's answer to [onDone], so the card reloads only on success.
class _RecordSheet extends ConsumerStatefulWidget {
  const new({required this.step, required this.onDone});

  final CloseStep step;
  final ValueChanged<Result<TransferDetail>> onDone;

  @override
  ConsumerState<_RecordSheet> createState() => _RecordSheetState();
}

class _RecordSheetState extends ConsumerState<_RecordSheet> {
  late Money _amount = widget.step.left ?? const Money(0);
  TransactionAccount? _from;
  TransactionAccount? _to;
  var _sending = false;

  Future<void> _submit(TransactionAccount from, TransactionAccount to) async {
    if (_sending) return;
    setState(() => _sending = true);
    final result = await ref.read(recordTransferProvider)(
      NewTransfer(
        kind: widget.step.kind,
        amount: _amount,
        fromAccountId: from.id,
        toAccountId: to.id,
      ),
    );
    // A sheet dragged away mid request is no longer current; popping then
    // would close the screen beneath it.
    if (mounted && ModalRoute.of(context)!.isCurrent) {
      Navigator.of(context).pop();
    }
    widget.onDone(result);
  }

  Future<TransactionAccount?> _pick(
    String title,
    List<TransactionAccount> options,
    TransactionAccount current,
  ) async {
    final picked = await showOptionsSheet<TransactionAccount>(
      context,
      title: title,
      options: [
        for (final account in options)
          PickerOption(
            value: account,
            label: account.name,
            subtitle: account.institution,
            key: Key('monthly-close-account-${account.id}'),
            selected: account.id == current.id,
          ),
      ],
    );
    return picked?.$1;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final muted = AppTextStyles.bodyMd.copyWith(
      color: context.palette.onSurfaceVariant,
    );
    final accounts = ref.watch(_accountsProvider);
    if (accounts case AsyncError()) {
      return _Blocked(message: l10n.closeAccountsFailed);
    }
    final all = accounts.value;
    if (all == null) return const PerformancePending(height: 160);
    final froms = _cashOf(all, EntityKind.company);
    final tos = _cashOf(all, EntityKind.personal);
    if (froms.isEmpty || tos.isEmpty) {
      return _Blocked(message: l10n.closeNoAccounts);
    }
    final from = _from ?? froms.first;
    final to = _to ?? tos.first;
    return PopScope(
      canPop: !_sending,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(l10n.closeRecordHint, style: muted),
          const SizedBox(height: AppSpacing.md),
          CdCurrencyInput(
            key: MonthlyCloseCard.amountKey,
            label: l10n.closeAmount,
            initial: _amount,
            large: false,
            onChanged: (value) => setState(() => _amount = value),
          ),
          CdListRow(
            title: l10n.closeFrom,
            subtitle: from.name,
            padding: EdgeInsets.zero,
            chevron: froms.length > 1,
            onTap: froms.length > 1 && !_sending
                ? () async {
                    final picked = await _pick(l10n.closeFrom, froms, from);
                    if (picked != null) setState(() => _from = picked);
                  }
                : null,
          ),
          CdListRow(
            title: l10n.closeTo,
            subtitle: to.name,
            padding: EdgeInsets.zero,
            chevron: tos.length > 1,
            onTap: tos.length > 1 && !_sending
                ? () async {
                    final picked = await _pick(l10n.closeTo, tos, to);
                    if (picked != null) setState(() => _to = picked);
                  }
                : null,
          ),
          const SizedBox(height: AppSpacing.md),
          CdButton(
            key: MonthlyCloseCard.submitKey,
            label: l10n.closeSubmit,
            loading: _sending,
            expand: true,
            onPressed: _amount.cents > 0 ? () => _submit(from, to) : null,
          ),
        ],
      ),
    );
  }
}

/// Why nothing can be recorded, over the submit button kept disabled.
class _Blocked extends StatelessWidget {
  const new({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Text(
        message,
        style: AppTextStyles.bodyMd.copyWith(
          color: context.palette.onSurfaceVariant,
        ),
      ),
      const SizedBox(height: AppSpacing.md),
      CdButton(
        key: MonthlyCloseCard.submitKey,
        label: AppLocalizations.of(context).closeSubmit,
        expand: true,
        onPressed: null,
      ),
    ],
  );
}
