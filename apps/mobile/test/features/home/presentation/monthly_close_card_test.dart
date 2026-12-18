import 'dart:async';

import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/money/money_format.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/clock.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/home/data/fake_home_repository.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/home_screen.dart';
import 'package:cashdeck/features/home/presentation/monthly_close_card.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:cashdeck/features/transactions/domain/transaction.dart';
import 'package:cashdeck/features/transactions/transactions_providers.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/app_harness.dart';
import '../../../support/builders.dart';
import '../../../support/mocks.dart';
import '../../../support/pump_app.dart';
import '../monthly_close_fixtures.dart';

final class _MockTransfers extends Mock implements TransfersRepository;

TransactionAccount _account(
  String id,
  EntityKind owner,
  AccountType type, {
  bool reserve = false,
  String? name,
  String currency = 'BRL',
}) => TransactionAccount(
  id: id,
  name: name ?? id,
  owner: owner,
  institution: 'Banco Exemplo',
  type: type,
  isReserve: reserve,
  balance: Money(0, currency: currency),
);

// The reserve sorts first by name, so only the reserves-last rule puts
// pj-checking ahead of it.
final List<TransactionAccount> _accounts = [
  _account(
    'pj-reserve',
    EntityKind.company,
    AccountType.savings,
    reserve: true,
    name: 'a-reserve',
  ),
  _account('pj-card', EntityKind.company, AccountType.creditCard),
  _account('pj-checking', EntityKind.company, AccountType.checking),
  _account('pf-card', EntityKind.personal, AccountType.creditCard),
  _account('pf-invest', EntityKind.personal, AccountType.investment),
  _account('pf-checking', EntityKind.personal, AccountType.checking),
];

const NewTransfer _anyTransfer = NewTransfer(
  kind: TransferKind.proLabore,
  amount: Money(580_000),
  fromAccountId: 'pj-checking',
  toAccountId: 'pf-checking',
);

final List<TransactionAccount> _twoPj = [
  _account('pj-a', EntityKind.company, AccountType.checking),
  _account('pj-b', EntityKind.company, AccountType.checking),
  _account('pf-checking', EntityKind.personal, AccountType.checking),
];

Future<void> settle0(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 500));
}

TransferDetail _detail(NewTransfer transfer) => TransferDetail(
  id: 'transfer-1',
  kind: transfer.kind,
  amount: transfer.amount,
  at: testNow,
  rail: 'Pix',
  from: const TransferParty(
    owner: EntityKind.company,
    holder: 'Empresa Exemplo',
    account: 'Conta PJ',
  ),
  to: const TransferParty(
    owner: EntityKind.personal,
    holder: 'Pessoa Exemplo',
    account: 'Conta PF',
  ),
);

Finder _inCard(Finder matching) => find.descendant(
  of: find.byKey(MonthlyCloseCard.cardKey),
  matching: matching,
);

Finder _money(Money value) =>
    _inCard(find.textContaining(MoneyFormat.format(value)));

Finder get _proLaboreAction =>
    find.byKey(MonthlyCloseCard.actionKey(TransferKind.proLabore));

Finder get _distributionAction =>
    find.byKey(MonthlyCloseCard.actionKey(TransferKind.profitDistribution));

Finder get _amountField => find.descendant(
  of: find.byKey(MonthlyCloseCard.amountKey),
  matching: find.byType(EditableText),
);

class _Harness {
  new(this.tester);

  final WidgetTester tester;
  final home = MockHomeRepository();
  final transfers = _MockTransfers();
  final transactions = MockTransactionsRepository();

  Future<void> pump({
    List<TransactionAccount>? accounts,
    Result<List<TransactionAccount>>? accountsAnswer,
  }) async {
    when(transactions.accounts)
        .thenAnswer((_) async => accountsAnswer ?? Ok(accounts ?? _accounts));
    await tester.pumpApp(
      const SingleChildScrollView(child: MonthlyCloseCard()),
      overrides: [
        homeRepositoryProvider.overrideWithValue(home),
        transfersRepositoryProvider.overrideWithValue(transfers),
        transactionsRepositoryProvider.overrideWithValue(transactions),
      ],
    );
    await settle(tester);
  }

  Future<void> open(TransferKind kind) async {
    await tester.tap(find.byKey(MonthlyCloseCard.actionKey(kind)));
    await settle(tester);
  }

  String get typed => tester.widget<EditableText>(_amountField).controller.text;

  Future<void> type(String digits) async {
    await tester.enterText(_amountField, digits);
    await tester.pump();
  }

  Future<void> submit() async {
    await tester.tap(
      find.byKey(MonthlyCloseCard.submitKey),
      warnIfMissed: false,
    );
    await settle(tester);
  }

  NewTransfer get sent =>
      verify(() => transfers.record(captureAny())).captured.single
          as NewTransfer;
}

void main() {
  setUpAll(
    () => registerFallbackValue(
      const NewTransfer(
        kind: TransferKind.proLabore,
        amount: Money(1),
        fromAccountId: 'a',
        toAccountId: 'b',
      ),
    ),
  );

  testWidgets('step 1 with money left shows its action and step 2 has none', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    await h.pump();

    expect(find.byKey(MonthlyCloseCard.cardKey), findsOneWidget);
    expect(_proLaboreAction, findsOneWidget);
    expect(_distributionAction, findsNothing);
    expect(_money(closeCash), findsOneWidget);
    expect(_money(closeReserve), findsOneWidget);
    expect(_money(closePending), findsOneWidget);
    expect(_money(const Money(780_000)), findsOneWidget);
  });

  testWidgets('step 1 done and profit left shows the step 2 action only', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose)
        .thenAnswer((_) async => Ok(testClose(proLaboreLeft: const Money(0))));
    await h.pump();

    expect(_proLaboreAction, findsNothing);
    expect(_distributionAction, findsOneWidget);
  });

  testWidgets('everything recorded leaves no action at all', (tester) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer(
      (_) async => Ok(
        testClose(
          proLaboreLeft: const Money(0),
          distributionLeft: const Money(0),
        ),
      ),
    );
    await h.pump();

    expect(find.byKey(MonthlyCloseCard.cardKey), findsOneWidget);
    expect(_proLaboreAction, findsNothing);
    expect(_distributionAction, findsNothing);
  });

  testWidgets('a missing revenue shows step 2 unknown, with no action', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer(
      (_) async => Ok(
        testClose(
          proLaboreLeft: const Money(0),
          distributionAmount: null,
          distributionLeft: null,
          revenueMissing: true,
        ),
      ),
    );
    await h.pump();

    expect(
      _inCard(find.textContaining(l10n.closeProfitUnknown('setembro'))),
      findsOneWidget,
    );
    expect(_distributionAction, findsNothing);
    expect(_proLaboreAction, findsNothing);
    expect(_money(const Money(0)), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a missing revenue with step 1 left keeps step 1 actionable', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer(
      (_) async => Ok(
        testClose(
          distributionAmount: null,
          distributionLeft: null,
          revenueMissing: true,
        ),
      ),
    );
    await h.pump();

    expect(_proLaboreAction, findsOneWidget);
    expect(_distributionAction, findsNothing);
  });

  testWidgets('the month label comes from the competence, not the clock', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer(
      (_) async => Ok(testClose(competence: const YearMonth(2026, 7))),
    );
    await h.pump();
    expect(_inCard(find.textContaining('julho')), findsOneWidget);

    when(h.home.monthlyClose).thenAnswer(
      (_) async => Ok(testClose(competence: const YearMonth(2025, 3))),
    );
    final container = ProviderScope.containerOf(
      tester.element(find.byKey(MonthlyCloseCard.cardKey)),
    );
    container.invalidate(monthlyCloseProvider);
    await settle(tester);
    expect(_inCard(find.textContaining('março')), findsOneWidget);
    expect(_inCard(find.textContaining('julho')), findsNothing);
  });

  testWidgets('the sheet prefills the amount from what is left', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    await h.pump();

    await h.open(TransferKind.proLabore);

    expect(_amountField, findsOneWidget);
    expect(h.typed, MoneyFormat.digits(const Money(580_000)));
  });

  testWidgets('submitting records once from the PJ cash to the PF cash', (
    tester,
  ) async {
    final h = _Harness(tester);
    final closes = [
      testClose(),
      testClose(
        proLaboreLeft: const Money(0),
        proLaboreRecorded: const Money(780_000),
      ),
    ];
    var loads = 0;
    when(h.home.monthlyClose)
        .thenAnswer((_) async => Ok(closes[loads++ > 0 ? 1 : 0]));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump();
    await h.open(TransferKind.proLabore);

    await h.submit();

    final sent = h.sent;
    expect(sent.kind, TransferKind.proLabore);
    expect(sent.amount, const Money(580_000));
    expect(sent.fromAccountId, 'pj-checking');
    expect(sent.toAccountId, 'pf-checking');
    verify(h.home.monthlyClose).called(2);
    expect(_proLaboreAction, findsNothing);
    expect(_distributionAction, findsOneWidget);
  });

  testWidgets('a PJ reserve account is used only when no other one fits', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump(
      accounts: [
        _account('pj-card', EntityKind.company, AccountType.creditCard),
        _account(
          'pj-reserve',
          EntityKind.company,
          AccountType.savings,
          reserve: true,
        ),
        _account('pf-card', EntityKind.personal, AccountType.creditCard),
        _account('pf-wallet', EntityKind.personal, AccountType.wallet),
      ],
    );
    await h.open(TransferKind.proLabore);

    await h.submit();

    final sent = h.sent;
    expect(sent.fromAccountId, 'pj-reserve');
    expect(sent.toAccountId, 'pf-wallet');
  });

  testWidgets('the amount can be edited, above what is left too', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump();
    await h.open(TransferKind.proLabore);

    await h.type('600000');
    await h.submit();

    expect(h.sent.amount, const Money(600_000));
  });

  testWidgets('a zero amount cannot be submitted', (tester) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump();
    await h.open(TransferKind.proLabore);

    await h.type('0');
    await h.submit();
    await h.type('');
    await h.submit();

    verifyNever(() => h.transfers.record(any()));
    expect(tester.takeException(), isNull);
  });

  testWidgets('a second tap while the request is in flight records once', (
    tester,
  ) async {
    final h = _Harness(tester);
    final pending = Completer<Result<TransferDetail>>();
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer((_) => pending.future);
    await h.pump();
    await h.open(TransferKind.proLabore);

    await tester.tap(find.byKey(MonthlyCloseCard.submitKey));
    await tester.pump();
    await tester.tap(
      find.byKey(MonthlyCloseCard.submitKey),
      warnIfMissed: false,
    );
    await tester.pump();
    await tester.tap(
      find.byKey(MonthlyCloseCard.submitKey),
      warnIfMissed: false,
    );
    await tester.pump();

    verify(() => h.transfers.record(any())).called(1);
    pending.complete(
      Ok(
        _detail(
          const NewTransfer(
            kind: TransferKind.proLabore,
            amount: Money(580_000),
            fromAccountId: 'pj-checking',
            toAccountId: 'pf-checking',
          ),
        ),
      ),
    );
    await settle(tester);
    verifyNoMoreInteractions(h.transfers);
  });

  testWidgets(
    'a failed record shows the failure and leaves the card as it was',
    (tester) async {
      final h = _Harness(tester);
      when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
      when(() => h.transfers.record(any()))
          .thenAnswer((_) async => const Err(NetworkFailure()));
      await h.pump();
      await h.open(TransferKind.proLabore);

      await h.submit();

      expect(find.text(l10n.errorNetwork), findsOneWidget);
      verify(h.home.monthlyClose).called(1);
      expect(_money(const Money(780_000)), findsOneWidget);
      expect(_proLaboreAction, findsOneWidget);
      expect(_distributionAction, findsNothing);
    },
  );

  testWidgets('a failed load shows a retry that loads again', (tester) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose)
        .thenAnswer((_) async => const Err(NetworkFailure()));
    await h.pump();

    expect(find.byKey(MonthlyCloseCard.retryKey), findsOneWidget);
    expect(_proLaboreAction, findsNothing);

    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    await tester.tap(find.byKey(MonthlyCloseCard.retryKey));
    await settle(tester);

    expect(find.byKey(MonthlyCloseCard.retryKey), findsNothing);
    expect(_proLaboreAction, findsOneWidget);
  });

  testWidgets('with no PJ cash account the action does not crash or record', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump(
      accounts: [
        _account('pj-card', EntityKind.company, AccountType.creditCard),
        _account('pf-checking', EntityKind.personal, AccountType.checking),
      ],
    );

    await tester.tap(_proLaboreAction, warnIfMissed: false);
    await settle(tester);
    expect(find.text(l10n.closeNoAccounts), findsOneWidget);
    await h.submit();

    verifyNever(() => h.transfers.record(any()));
    expect(tester.takeException(), isNull);
  });

  testWidgets('a non-BRL PJ account is never the default source', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump(
      accounts: [
        _account(
          'pj-usd',
          EntityKind.company,
          AccountType.checking,
          name: 'a-usd',
          currency: 'USD',
        ),
        _account('pj-checking', EntityKind.company, AccountType.checking),
        _account('pf-checking', EntityKind.personal, AccountType.checking),
      ],
    );
    await h.open(TransferKind.proLabore);

    await h.submit();

    expect(h.sent.fromAccountId, 'pj-checking');
  });

  testWidgets('with only non-BRL PJ cash the sheet is blocked', (tester) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump(
      accounts: [
        _account(
          'pj-usd',
          EntityKind.company,
          AccountType.checking,
          currency: 'USD',
        ),
        _account('pf-checking', EntityKind.personal, AccountType.checking),
      ],
    );

    await h.open(TransferKind.proLabore);
    await h.submit();

    expect(find.text(l10n.closeNoAccounts), findsOneWidget);
    verifyNever(() => h.transfers.record(any()));
  });

  testWidgets('back does not close the sheet while the request is in flight', (
    tester,
  ) async {
    final h = _Harness(tester);
    final pending = Completer<Result<TransferDetail>>();
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer((_) => pending.future);
    await h.pump();
    await h.open(TransferKind.proLabore);

    await tester.tap(find.byKey(MonthlyCloseCard.submitKey));
    await tester.pump();
    await tester.binding.handlePopRoute();
    await tester.pump(const Duration(seconds: 1));

    expect(find.byKey(MonthlyCloseCard.amountKey), findsOneWidget);

    pending.complete(
      Ok(
        _detail(
          const NewTransfer(
            kind: TransferKind.proLabore,
            amount: Money(580_000),
            fromAccountId: 'pj-checking',
            toAccountId: 'pf-checking',
          ),
        ),
      ),
    );
    await settle(tester);
    expect(find.byKey(MonthlyCloseCard.amountKey), findsNothing);
  });

  testWidgets('a sheet removed mid request still reloads and says so', (
    tester,
  ) async {
    final h = _Harness(tester);
    final pending = Completer<Result<TransferDetail>>();
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer((_) => pending.future);
    await h.pump();
    await h.open(TransferKind.proLabore);

    await tester.tap(find.byKey(MonthlyCloseCard.submitKey));
    await tester.pump();
    Navigator.of(tester.element(find.byKey(MonthlyCloseCard.amountKey))).pop();
    await settle(tester);
    expect(find.byKey(MonthlyCloseCard.amountKey), findsNothing);

    pending.complete(
      Ok(
        _detail(
          const NewTransfer(
            kind: TransferKind.proLabore,
            amount: Money(580_000),
            fromAccountId: 'pj-checking',
            toAccountId: 'pf-checking',
          ),
        ),
      ),
    );
    await settle(tester);

    verify(h.home.monthlyClose).called(2);
    expect(find.text(l10n.closeRecorded), findsOneWidget);
  });

  testWidgets('the From row opens the picker and its choice is recorded', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump(accounts: _twoPj);
    await h.open(TransferKind.proLabore);

    await tester.tap(find.text(l10n.closeFrom));
    await settle(tester);
    await tester.tap(find.byKey(const Key('monthly-close-account-pj-b')));
    await settle(tester);
    await h.submit();

    expect(h.sent.fromAccountId, 'pj-b');
  });

  testWidgets('the From row is dead while sending, then the sheet closes', (
    tester,
  ) async {
    final h = _Harness(tester);
    final pending = Completer<Result<TransferDetail>>();
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer((_) => pending.future);
    await h.pump(accounts: _twoPj);
    await h.open(TransferKind.proLabore);

    await tester.tap(find.byKey(MonthlyCloseCard.submitKey));
    await tester.pump();
    await tester.tap(find.text(l10n.closeFrom), warnIfMissed: false);
    await settle0(tester);

    expect(find.byKey(const Key('monthly-close-account-pj-b')), findsNothing);

    pending.complete(Ok(_detail(_anyTransfer)));
    await settle(tester);

    expect(find.byKey(MonthlyCloseCard.submitKey), findsNothing);
    verify(h.home.monthlyClose).called(2);
    expect(find.text(l10n.closeRecorded), findsOneWidget);
  });

  testWidgets('completing during the sheet exit keeps the card and reloads', (
    tester,
  ) async {
    final h = _Harness(tester);
    final pending = Completer<Result<TransferDetail>>();
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer((_) => pending.future);
    await h.pump();
    await h.open(TransferKind.proLabore);

    await tester.tap(find.byKey(MonthlyCloseCard.submitKey));
    await tester.pump();
    Navigator.of(tester.element(find.byKey(MonthlyCloseCard.amountKey))).pop();
    await tester.pump(const Duration(milliseconds: 20));
    pending.complete(Ok(_detail(_anyTransfer)));
    await tester.pump(const Duration(milliseconds: 20));

    expect(find.byKey(MonthlyCloseCard.cardKey), findsOneWidget);
    await settle(tester);
    expect(find.byKey(MonthlyCloseCard.cardKey), findsOneWidget);
    verify(h.home.monthlyClose).called(2);
  });

  test('the home refresh list includes the monthly close', () {
    expect(HomeScreen.refreshed, contains(monthlyCloseProvider));
  });

  testWidgets('with no PF cash account the action does not crash or record', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    when(() => h.transfers.record(any())).thenAnswer(
      (invocation) async =>
          Ok(_detail(invocation.positionalArguments.single as NewTransfer)),
    );
    await h.pump(
      accounts: [
        _account('pj-checking', EntityKind.company, AccountType.checking),
        _account('pf-invest', EntityKind.personal, AccountType.investment),
      ],
    );

    await tester.tap(_proLaboreAction, warnIfMissed: false);
    await settle(tester);
    expect(find.text(l10n.closeNoAccounts), findsOneWidget);
    await h.submit();

    verifyNever(() => h.transfers.record(any()));
    expect(tester.takeException(), isNull);
  });

  testWidgets('an accounts list that fails to load does not crash or record', (
    tester,
  ) async {
    final h = _Harness(tester);
    when(h.home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    await h.pump(accountsAnswer: const Err(NetworkFailure()));

    await tester.tap(_proLaboreAction, warnIfMissed: false);
    await settle(tester);
    await h.submit();

    verifyNever(() => h.transfers.record(any()));
    expect(tester.takeException(), isNull);
  });

  testWidgets('the company home shows the close card', (tester) async {
    final home = MockHomeRepository();
    final fake = FakeHomeRepository(
      FixedClock(testNow),
      latency: Duration.zero,
    );
    when(home.personal).thenAnswer((_) => fake.personal());
    when(home.company).thenAnswer((_) => fake.company());
    when(home.monthlyClose).thenAnswer((_) async => Ok(testClose()));
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: 8000,
      overrides: [homeRepositoryProvider.overrideWithValue(home)],
    );

    await pickScope(tester, EntityScope.company);

    expect(find.byKey(MonthlyCloseCard.cardKey), findsOneWidget);
    expect(_proLaboreAction, findsOneWidget);
  });
}
