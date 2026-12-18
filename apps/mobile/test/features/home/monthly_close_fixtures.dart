import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';

const closeCash = Money(4_618_000);
const closeReserve = Money(1_234_500);
const closePending = Money(345_600);

/// By default step 1 still has money to send, so step 2 is locked.
MonthlyClose testClose({
  YearMonth competence = const YearMonth(2026, 9),
  Money proLaboreLeft = const Money(580_000),
  Money proLaboreRecorded = const Money(200_000),
  Money? distributionAmount = const Money(1_200_000),
  Money? distributionLeft = const Money(1_200_000),
  Money distributionRecorded = const Money(0),
  bool revenueMissing = false,
}) => MonthlyClose(
  competence: competence,
  cash: closeCash,
  reserve: closeReserve,
  pending: closePending,
  revenueMissing: revenueMissing,
  proLabore: CloseStep(
    order: 1,
    kind: TransferKind.proLabore,
    amount: proLaboreLeft + proLaboreRecorded,
    recorded: proLaboreRecorded,
    left: proLaboreLeft,
  ),
  distribution: CloseStep(
    order: 2,
    kind: TransferKind.profitDistribution,
    amount: distributionAmount,
    recorded: distributionRecorded,
    left: distributionLeft,
  ),
);
