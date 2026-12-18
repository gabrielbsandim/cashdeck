import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:equatable/equatable.dart';

/// One transfer of the close: what it should be, what already went and what
/// is still to send. Profit has no amount nor left while revenue is unknown.
final class CloseStep extends Equatable {
  const new({
    required this.order,
    required this.kind,
    required this.amount,
    required this.recorded,
    required this.left,
  });

  final int order;
  final TransferKind kind;
  final Money? amount;
  final Money recorded;
  final Money? left;

  @override
  List<Object?> get props => [order, kind, amount, recorded, left];
}

/// The company's close of [competence]: taxes and bills stay, pro-labore goes
/// first and profit after it.
final class MonthlyClose extends Equatable {
  const new({
    required this.competence,
    required this.cash,
    required this.reserve,
    required this.pending,
    required this.revenueMissing,
    required this.proLabore,
    required this.distribution,
  });

  final YearMonth competence;
  final Money cash;
  final Money reserve;
  final Money pending;
  final bool revenueMissing;
  final CloseStep proLabore;
  final CloseStep distribution;

  /// Profit waits until the pro-labore is all sent, so each stays traceable.
  bool get distributionLocked => (proLabore.left?.cents ?? 0) > 0;

  @override
  List<Object?> get props => [
    competence,
    cash,
    reserve,
    pending,
    revenueMissing,
    proLabore,
    distribution,
  ];
}
