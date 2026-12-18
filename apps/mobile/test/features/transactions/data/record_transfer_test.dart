import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/network/json_reader.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/clock.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/transactions/application/transactions_use_cases.dart';
import 'package:cashdeck/features/transactions/data/api_transfers_repository.dart';
import 'package:cashdeck/features/transactions/data/fake_transfers_repository.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:cashdeck/features/transactions/transactions_providers.dart';
import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/builders.dart';
import '../../../support/stub_http_adapter.dart';

final class _MockTransfers extends Mock implements TransfersRepository;

JsonMap _money(int cents) => {'cents': cents, 'currency': 'BRL'};

JsonMap _party(String owner, String accountId) => {
  'owner': owner,
  'holder': 'Titular Exemplo',
  'account': 'Conta Exemplo',
  'accountId': accountId,
};

JsonMap _detail(String kind, int cents) => {
  'id': 'transfer-1',
  'kind': kind,
  'amount': _money(cents),
  'at': '2026-10-08T12:00:00.000Z',
  'rail': 'PIX',
  'from': _party('PJ', 'pj-checking'),
  'to': _party('PF', 'pf-checking'),
  'document': null,
  'neutral': kind != 'PRO_LABORE',
};

NewTransfer _transfer({
  TransferKind kind = TransferKind.proLabore,
  Money amount = const Money(580_000),
}) => NewTransfer(
  kind: kind,
  amount: amount,
  fromAccountId: 'pj-checking',
  toAccountId: 'pf-checking',
);

Dio _serving(StubResponse Function(RequestOptions options) answer) =>
    stubDio((options) {
      if (options.method == 'POST' && options.path == '/api/v1/transfers') {
        return answer(options);
      }
      return const StubResponse(404);
    });

T _ok<T>(Result<T> result) => (result as Ok<T>).value;

void main() {
  group('ApiTransfersRepository.record', () {
    test('POSTs a pro-labore with exactly the four fields, no at', () async {
      final dio = _serving(
        (_) => StubResponse(201, {'data': _detail('PRO_LABORE', 580_000)}),
      );

      final result = await ApiTransfersRepository(dio).record(_transfer());

      final request = adapterOf(dio).requests.single;
      expect(request.method, 'POST');
      expect(request.path, '/api/v1/transfers');
      expect(request.data, {
        'kind': 'PRO_LABORE',
        'amountCents': 580_000,
        'fromAccountId': 'pj-checking',
        'toAccountId': 'pf-checking',
      });
      expect((request.data as JsonMap).containsKey('at'), isFalse);
      final detail = _ok(result);
      expect(detail.id, 'transfer-1');
      expect(detail.kind, TransferKind.proLabore);
      expect(detail.amount, const Money(580_000));
    });

    test('writes each kind the way the API names it', () async {
      final dio = _serving(
        (_) => StubResponse(201, {'data': _detail('PROFIT_DISTRIBUTION', 1)}),
      );
      final repository = ApiTransfersRepository(dio);

      await repository.record(_transfer(kind: TransferKind.profitDistribution));
      await repository.record(
        _transfer(kind: TransferKind.capitalContribution),
      );

      final kinds = [
        for (final request in adapterOf(dio).requests)
          (request.data as JsonMap)['kind'],
      ];
      expect(kinds, ['PROFIT_DISTRIBUTION', 'CAPITAL_CONTRIBUTION']);
    });

    test('sends the amount as whole cents of the Money', () async {
      final dio = _serving(
        (_) => StubResponse(201, {'data': _detail('PRO_LABORE', 1)}),
      );

      await ApiTransfersRepository(dio)
          .record(_transfer(amount: const Money(1)));

      expect(
        (adapterOf(dio).requests.single.data as JsonMap)['amountCents'],
        1,
      );
    });

    test('a rejected transfer is the server message, not a value', () async {
      final dio = _serving(
        (_) => const StubResponse(422, {
          'error': {'code': 'VALIDATION_ERROR', 'message': 'Wrong direction'},
        }),
      );

      final result = await ApiTransfersRepository(dio).record(_transfer());

      expect(result, isA<Err<TransferDetail>>());
    });

    test('a server error is a failure', () async {
      final dio = _serving((_) => const StubResponse(500));

      expect(
        await ApiTransfersRepository(dio).record(_transfer()),
        const Err<TransferDetail>(ServerFailure()),
      );
    });
  });

  group('FakeTransfersRepository.record', () {
    test('returns a detail of the same kind and amount', () async {
      final repository = FakeTransfersRepository(
        FixedClock(testNow),
        latency: Duration.zero,
      );

      final detail = _ok(
        await repository.record(
          _transfer(kind: TransferKind.profitDistribution),
        ),
      );

      expect(detail.kind, TransferKind.profitDistribution);
      expect(detail.amount, const Money(580_000));
      expect(detail.from.owner, EntityKind.company);
      expect(detail.to.owner, EntityKind.personal);
    });
  });

  group('RecordTransfer', () {
    setUpAll(() => registerFallbackValue(_transfer()));

    test(
      'hands the transfer to the repository and returns its answer',
      () async {
        final repository = _MockTransfers();
        final detail = _ok(
          await FakeTransfersRepository(
            FixedClock(testNow),
            latency: Duration.zero,
          ).record(_transfer()),
        );
        when(() => repository.record(any()))
            .thenAnswer((_) async => Ok(detail));

        final result = await RecordTransfer(repository)(_transfer());

        expect(result, Ok(detail));
        final sent =
            verify(() => repository.record(captureAny())).captured.single
                as NewTransfer;
        expect(sent.kind, TransferKind.proLabore);
        expect(sent.amount, const Money(580_000));
        expect(sent.fromAccountId, 'pj-checking');
        expect(sent.toAccountId, 'pf-checking');
      },
    );

    test('the provider reads the fake backend', () {
      final container = ProviderContainer();
      addTearDown(container.dispose);

      expect(container.read(recordTransferProvider), isA<RecordTransfer>());
    });
  });
}
