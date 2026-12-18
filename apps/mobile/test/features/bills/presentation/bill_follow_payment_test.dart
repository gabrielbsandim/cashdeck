import 'dart:async';

import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/features/bills/bills_providers.dart';
import 'package:cashdeck/features/bills/domain/bill.dart';
import 'package:cashdeck/features/bills/domain/bills_repository.dart';
import 'package:cashdeck/features/bills/presentation/bills_controller.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/builders.dart';
import '../../../support/mocks.dart';

void main() {
  final waiting = testBill(status: BillStatus.needsConfirmation);
  final processing = testBill(status: BillStatus.scheduled);
  final paid = testBill(status: BillStatus.paid);
  final detail = billDetailControllerProvider('bill-1');
  const everyDelay = Duration(seconds: 60);

  late MockBillsRepository repository;
  late ProviderContainer container;
  late ProviderSubscription<AsyncValue<Bill>> screen;
  late List<Result<Bill>> answers;
  late int reads;

  setUpAll(() => registerFallbackValue(EntityKind.personal));

  Future<void> open(WidgetTester tester) async {
    repository = MockBillsRepository();
    reads = 0;
    answers = [Ok(waiting)];
    when(() => repository.get('bill-1')).thenAnswer((_) async {
      reads++;
      return answers.length > 1 ? answers.removeAt(0) : answers.first;
    });
    when(
      () => repository.list(
        owner: any(named: 'owner'),
        cursor: any(named: 'cursor'),
      ),
    ).thenAnswer((_) async => Ok(BillPage(bills: [processing])));
    container = ProviderContainer(
      overrides: [billsRepositoryProvider.overrideWithValue(repository)],
    );
    addTearDown(container.dispose);
    screen = container.listen(detail, (_, _) {});
    await tester.pump();
    reads = 0;
  }

  Future<void> pay(Bill answer) async {
    when(() => repository.pay('bill-1', confirmed: true))
        .thenAnswer((_) async => Ok(answer));
    await container.read(detail.notifier).pay(confirmed: true);
  }

  BillStatus? shown() => container.read(detail).value?.status;

  BillStatus? listed() =>
      container.read(billsControllerProvider).value?.bills.single.status;

  testWidgets('a payment in processing turns paid by itself', (tester) async {
    await open(tester);
    container.listen(billsControllerProvider, (_, _) {});
    await pay(processing);
    await tester.pump(const Duration(milliseconds: 1));
    expect(shown(), BillStatus.scheduled);
    expect(listed(), BillStatus.scheduled);

    answers = [Ok(processing), Ok(paid)];
    when(
      () => repository.list(
        owner: any(named: 'owner'),
        cursor: any(named: 'cursor'),
      ),
    ).thenAnswer((_) async => Ok(BillPage(bills: [paid])));
    await tester.pump(const Duration(seconds: 2));
    expect(shown(), BillStatus.scheduled);
    await tester.pump(const Duration(seconds: 3));
    expect(shown(), BillStatus.paid);
    await tester.pump();
    expect(listed(), BillStatus.paid);

    await tester.pump(everyDelay);
    expect(reads, 2);
    verify(() => repository.pay('bill-1', confirmed: true)).called(1);
  });

  testWidgets('a retried payment is followed too', (tester) async {
    await open(tester);
    when(() => repository.retry('bill-1'))
        .thenAnswer((_) async => Ok(processing));
    await container.read(detail.notifier).retry();

    answers = [Ok(paid)];
    await tester.pump(const Duration(seconds: 2));

    expect(shown(), BillStatus.paid);
    verify(() => repository.retry('bill-1')).called(1);
  });

  testWidgets('a payment already settled is not read again', (tester) async {
    await open(tester);
    await pay(paid);
    await tester.pump(everyDelay);

    expect(reads, 0);
  });

  testWidgets('a failed read keeps the bill and waits for the next', (
    tester,
  ) async {
    await open(tester);
    await pay(processing);

    answers = [const Err(NetworkFailure()), Ok(paid)];
    await tester.pump(const Duration(seconds: 2));
    expect(shown(), BillStatus.scheduled);
    await tester.pump(const Duration(seconds: 3));
    expect(shown(), BillStatus.paid);
  });

  testWidgets('closing the screen does not stop it, the last delay does', (
    tester,
  ) async {
    await open(tester);
    await pay(processing);
    answers = [Ok(processing)];
    screen.close();

    for (final delay in BillDetailController.followDelays) {
      await tester.pump(delay);
    }
    expect(reads, BillDetailController.followDelays.length);

    await tester.pump(everyDelay);
    expect(reads, BillDetailController.followDelays.length);
    expect(container.exists(detail), isFalse);
  });

  for (final action in ['pay', 'retry']) {
    testWidgets('leaving during $action still updates the list', (
      tester,
    ) async {
      await open(tester);
      container.listen(billsControllerProvider, (_, _) {});
      final bank = Completer<Result<Bill>>();
      when(() => repository.pay('bill-1', confirmed: true))
          .thenAnswer((_) => bank.future);
      when(() => repository.retry('bill-1')).thenAnswer((_) => bank.future);
      final notifier = container.read(detail.notifier);
      final sent = action == 'pay'
          ? notifier.pay(confirmed: true)
          : notifier.retry();
      screen.close();
      await tester.pump(const Duration(seconds: 1));

      bank.complete(Ok(processing));
      expect(await sent, isNull);
      await tester.pump(const Duration(milliseconds: 1));
      expect(listed(), BillStatus.scheduled);
      answers = [Ok(paid)];
      when(
        () => repository.list(
          owner: any(named: 'owner'),
          cursor: any(named: 'cursor'),
        ),
      ).thenAnswer((_) async => Ok(BillPage(bills: [paid])));
      await tester.pump(const Duration(seconds: 2));
      await tester.pump();

      expect(listed(), BillStatus.paid);
      await tester.pump(everyDelay);
      expect(container.exists(detail), isFalse);
    });
  }

  testWidgets('a page asked before the list reloads does not undo it', (
    tester,
  ) async {
    await open(tester);
    final older = Completer<Result<BillPage>>();
    when(() => repository.list(owner: any(named: 'owner'))).thenAnswer(
      (_) async => Ok(BillPage(bills: [processing], nextCursor: 'next')),
    );
    when(
      () => repository.list(
        owner: any(named: 'owner'),
        cursor: 'next',
      ),
    ).thenAnswer((_) => older.future);
    container.listen(billsControllerProvider, (_, _) {});
    await tester.pump();
    final more = container.read(billsControllerProvider.notifier).loadMore();

    when(() => repository.list(owner: any(named: 'owner')))
        .thenAnswer((_) async => Ok(BillPage(bills: [paid])));
    container.invalidate(billsControllerProvider);
    await tester.pump(const Duration(milliseconds: 1));
    older.complete(const Ok(BillPage(bills: [])));
    await more;

    expect(listed(), BillStatus.paid);
  });

  testWidgets('a read from before a second payment changes nothing', (
    tester,
  ) async {
    await open(tester);
    await pay(processing);
    final slow = Completer<Result<Bill>>();
    when(() => repository.get('bill-1')).thenAnswer((_) => slow.future);
    await tester.pump(const Duration(seconds: 2));

    await pay(processing);
    slow.complete(Ok(testBill(status: BillStatus.failed)));
    await tester.pump();
    expect(shown(), BillStatus.scheduled);

    when(() => repository.get('bill-1')).thenAnswer((_) async {
      reads++;
      return Ok(paid);
    });
    await tester.pump(const Duration(seconds: 2));
    expect(shown(), BillStatus.paid);
    await tester.pump(everyDelay);
    expect(reads, 1);
  });

  testWidgets('nothing is read after the app lets the bill go', (tester) async {
    await open(tester);
    await pay(processing);
    container.dispose();
    await tester.pump(everyDelay);

    expect(reads, 0);
  });
}
