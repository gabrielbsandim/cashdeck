import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/network/json_reader.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/clock.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/home/application/home_use_cases.dart';
import 'package:cashdeck/features/home/data/api_home_repository.dart';
import 'package:cashdeck/features/home/data/fake_home_repository.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/monthly_close_card.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/builders.dart';
import '../../../support/mocks.dart';
import '../../../support/stub_http_adapter.dart';
import '../monthly_close_fixtures.dart';

JsonMap _money(int cents) => {'cents': cents, 'currency': 'BRL'};

JsonMap _closeJson({
  Object? distributionAmount,
  Object? distributionLeft,
  bool revenueMissing = false,
}) => {
  'competence': '2026-09',
  'cash': _money(4_618_000),
  'reserve': _money(1_234_500),
  'pending': _money(345_600),
  'revenueMissing': revenueMissing,
  'steps': [
    {
      'order': 1,
      'kind': 'PRO_LABORE',
      'amount': _money(780_000),
      'recorded': _money(200_000),
      'left': _money(580_000),
    },
    {
      'order': 2,
      'kind': 'PROFIT_DISTRIBUTION',
      'amount': distributionAmount,
      'recorded': _money(0),
      'left': distributionLeft,
    },
  ],
};

Dio _serving(StubResponse Function() answer) => stubDio((options) {
  if (options.method == 'GET' && options.path == '/api/v1/home/company/close') {
    return answer();
  }
  return const StubResponse(404);
});

T _ok<T>(Result<T> result) => (result as Ok<T>).value;

void main() {
  group('ApiHomeRepository.monthlyClose', () {
    test('parses the competence, the three totals and both steps', () async {
      final dio = _serving(
        () => StubResponse(200, {
          'data': _closeJson(
            distributionAmount: _money(1_200_000),
            distributionLeft: _money(1_200_000),
          ),
        }),
      );

      final close = _ok(await ApiHomeRepository(dio).monthlyClose());

      expect(close.competence, const YearMonth(2026, 9));
      expect(close.cash, closeCash);
      expect(close.reserve, closeReserve);
      expect(close.pending, closePending);
      expect(close.revenueMissing, isFalse);
      expect(close.proLabore.order, 1);
      expect(close.proLabore.kind, TransferKind.proLabore);
      expect(close.proLabore.amount, const Money(780_000));
      expect(close.proLabore.recorded, const Money(200_000));
      expect(close.proLabore.left, const Money(580_000));
      expect(close.distribution.order, 2);
      expect(close.distribution.kind, TransferKind.profitDistribution);
      expect(close.distribution.amount, const Money(1_200_000));
      expect(close.distribution.recorded, const Money(0));
      expect(close.distribution.left, const Money(1_200_000));
      expect(close.distributionLocked, isTrue);
    });

    test('step 2 amount and left null stay null with revenueMissing', () async {
      final dio = _serving(
        () => StubResponse(200, {'data': _closeJson(revenueMissing: true)}),
      );

      final close = _ok(await ApiHomeRepository(dio).monthlyClose());

      expect(close.revenueMissing, isTrue);
      expect(close.distribution.amount, isNull);
      expect(close.distribution.left, isNull);
      expect(close.distribution.recorded, const Money(0));
      expect(close.proLabore.left, const Money(580_000));
    });

    test('asks for the default month, without a month parameter', () async {
      final dio = _serving(
        () => StubResponse(200, {'data': _closeJson(revenueMissing: true)}),
      );

      await ApiHomeRepository(dio).monthlyClose();

      final request = adapterOf(dio).requests.single;
      expect(request.method, 'GET');
      expect(request.path, '/api/v1/home/company/close');
      expect(request.queryParameters, isEmpty);
    });

    test('maps 404 and 500 to failures', () async {
      expect(
        await ApiHomeRepository(_serving(() => const StubResponse(404)))
            .monthlyClose(),
        const Err<MonthlyClose>(NotFoundFailure()),
      );
      expect(
        await ApiHomeRepository(_serving(() => const StubResponse(500)))
            .monthlyClose(),
        const Err<MonthlyClose>(ServerFailure()),
      );
    });
  });

  group('FakeHomeRepository.monthlyClose', () {
    test('has pro-labore left to send, so step 2 is locked', () async {
      final repository = FakeHomeRepository(
        FixedClock(testNow),
        latency: Duration.zero,
      );

      final close = _ok(await repository.monthlyClose());

      expect(close.proLabore.kind, TransferKind.proLabore);
      expect(close.proLabore.left!.cents, greaterThan(0));
      expect(close.distribution.kind, TransferKind.profitDistribution);
      expect(close.revenueMissing, isFalse);
      expect(close.distributionLocked, isTrue);
    });
  });

  group('LoadMonthlyClose', () {
    test('answers what the repository answers', () async {
      final repository = MockHomeRepository();
      when(repository.monthlyClose).thenAnswer((_) async => Ok(testClose()));

      expect(await LoadMonthlyClose(repository)(), Ok(testClose()));
      verify(repository.monthlyClose).called(1);

      when(repository.monthlyClose)
          .thenAnswer((_) async => const Err(NetworkFailure()));
      expect(
        await LoadMonthlyClose(repository)(),
        const Err<MonthlyClose>(NetworkFailure()),
      );
    });
  });

  group('monthlyCloseProvider', () {
    test('loads the close through the repository', () async {
      final repository = MockHomeRepository();
      when(repository.monthlyClose).thenAnswer((_) async => Ok(testClose()));
      final container = ProviderContainer(
        overrides: [homeRepositoryProvider.overrideWithValue(repository)],
      );
      addTearDown(container.dispose);

      expect(await container.read(monthlyCloseProvider.future), testClose());
    });

    test('a failed load is an error, not a value', () async {
      final repository = MockHomeRepository();
      when(repository.monthlyClose)
          .thenAnswer((_) async => const Err(NetworkFailure()));
      final container = ProviderContainer(
        overrides: [homeRepositoryProvider.overrideWithValue(repository)],
      );
      addTearDown(container.dispose);
      container.listen(monthlyCloseProvider, (_, _) {});

      await expectLater(
        container.read(monthlyCloseProvider.future),
        throwsA(anything),
      );
    });
  });
}
