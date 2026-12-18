import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:flutter_test/flutter_test.dart';

import '../monthly_close_fixtures.dart';

void main() {
  test('step 2 is locked while pro-labore has something left', () {
    expect(testClose().distributionLocked, isTrue);
    expect(testClose(proLaboreLeft: const Money(1)).distributionLocked, isTrue);
  });

  test('step 2 is open once pro-labore has nothing left', () {
    expect(
      testClose(proLaboreLeft: const Money(0)).distributionLocked,
      isFalse,
    );
  });

  test('a step keeps a null amount and left for an unknown profit', () {
    final close = testClose(
      proLaboreLeft: const Money(0),
      distributionAmount: null,
      distributionLeft: null,
      revenueMissing: true,
    );

    expect(close.distribution.amount, isNull);
    expect(close.distribution.left, isNull);
    expect(close.distribution.kind, TransferKind.profitDistribution);
    expect(close.proLabore.kind, TransferKind.proLabore);
    expect(close.distributionLocked, isFalse);
  });

  test('closes with the same values are equal', () {
    expect(testClose(), testClose());
    expect(testClose(), isNot(testClose(proLaboreLeft: const Money(0))));
    expect(testClose().proLabore, isA<CloseStep>());
  });
}
