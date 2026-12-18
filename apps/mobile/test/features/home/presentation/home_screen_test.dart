import 'dart:async';

import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/clock.dart';
import 'package:cashdeck/core/widgets/money/privacy_toggle.dart';
import 'package:cashdeck/core/widgets/states/cd_error_state.dart';
import 'package:cashdeck/features/automation/automation_providers.dart';
import 'package:cashdeck/features/automation/domain/automation.dart';
import 'package:cashdeck/features/automation/presentation/automation_controller.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/home/data/fake_home_repository.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/company_home.dart';
import 'package:cashdeck/features/home/presentation/consolidated_home.dart';
import 'package:cashdeck/features/home/presentation/home_insights.dart';
import 'package:cashdeck/features/home/presentation/home_labels.dart';
import 'package:cashdeck/features/home/presentation/home_screen.dart';
import 'package:cashdeck/features/home/presentation/home_sections.dart';
import 'package:cashdeck/features/home/presentation/invoice_draft_editor.dart';
import 'package:cashdeck/features/home/presentation/new_invoice_form.dart';
import 'package:cashdeck/features/home/presentation/personal_home.dart';
import 'package:cashdeck/features/insights/data/fake_insights_repository.dart';
import 'package:cashdeck/features/insights/domain/insights.dart';
import 'package:cashdeck/features/insights/insights_providers.dart';
import 'package:cashdeck/features/transactions/presentation/transfer_detail_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/app_harness.dart';
import '../../../support/builders.dart';
import '../../../support/mocks.dart';
import '../../../support/pump_app.dart';

/// Início stacks the insight cards above the bills, budgets and alerts.
const double _homeHeight = 6200;

void main() {
  testWidgets('Início Pessoal shows balance, reserve, forecast and alerts', (
    tester,
  ) async {
    final app = await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
    );

    expect(find.byType(PersonalHome), findsOneWidget);
    expect(find.text(l10n.reserveTitle), findsOneWidget);
    expect(find.text(l10n.forecastTitle), findsOneWidget);
    expect(find.text(l10n.alertAssistedTitle('Aluguel')), findsOneWidget);
    expect(
      find.text('Acima do limite por pagamento, sem confirmação no app'),
      findsOneWidget,
    );
    expect(
      find.text(l10n.alertBudgetTitle(l10n.categoryRestaurants)),
      findsOneWidget,
    );
    expect(find.byKey(const Key('home-bill-bill-energy')), findsOneWidget);

    await tester.tap(find.byKey(HomeScreen.alertsKey));
    await settle(tester);
    expect(app.location, AppRoutes.alerts);
    app.router.pop();
    await settle(tester);

    await tester.tap(find.byKey(PersonalHome.alertsSeeAllKey));
    await settle(tester);
    expect(find.byKey(const Key('sheet-alert-1')), findsOneWidget);
    await tester.tap(find.byKey(const Key('sheet-alert-1')));
    await tester.tapAt(const Offset(200, 20));
    await settle(tester);

    await tester.tap(find.byKey(PersonalHome.alertsSeeAllKey));
    await settle(tester);
    await tester.tap(find.byKey(const Key('sheet-alert-0')));
    await settle(tester);
    expect(app.location, AppRoutes.bill('bill-rent'));
  });

  testWidgets('privacy hides the figures inside alerts and labels', (
    tester,
  ) async {
    await pumpRoute(tester, AppRoutes.home, screenHeight: _homeHeight);
    expect(find.textContaining('600'), findsWidgets);

    await tester.tap(find.byKey(PrivacyToggle.buttonKey));
    await settle(tester);

    expect(find.textContaining(r'R$ 600'), findsNothing);
    expect(find.textContaining('••••'), findsWidgets);
    expect(find.textContaining('18.742,30'), findsNothing);
  });

  testWidgets('the due list and a due bill lead to A pagar', (tester) async {
    final app = await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
    );

    await tester.tap(find.byKey(const Key('home-bill-bill-energy')));
    await settle(tester);
    expect(app.location, AppRoutes.bill('bill-energy'));

    app.router.go(AppRoutes.home);
    await settle(tester);
    await tester.tap(find.byKey(DueSoonSection.seeAllKey));
    await settle(tester);
    expect(app.location, AppRoutes.bills);
  });

  testWidgets('Início Empresa approves a draft and invoices a Pix', (
    tester,
  ) async {
    await pumpRoute(tester, AppRoutes.home, screenHeight: _homeHeight);
    await pickScope(tester, EntityScope.company);

    expect(find.byType(CompanyHome), findsOneWidget);
    await tester.tap(find.byKey(CompanyHome.editKey('draft-pomar')));
    await settle(tester);
    expect(find.byType(InvoiceDraftEditor), findsOneWidget);
    await tester.enterText(
      find.descendant(
        of: find.byKey(InvoiceDraftEditor.customerKey),
        matching: find.byType(EditableText),
      ),
      'Pomar Studio',
    );
    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);
    expect(find.text(l10n.draftSavedToast), findsOneWidget);
    expect(find.text(l10n.draftTitle('Pomar Studio')), findsOneWidget);

    await tester.tap(find.byKey(CompanyHome.approveKey('draft-pomar')));
    await settle(tester);
    expect(find.text(l10n.invoiceIssuedToast('Pomar Studio')), findsOneWidget);
    expect(find.byKey(CompanyHome.approveKey('draft-pomar')), findsNothing);

    await tester.tap(find.byKey(CompanyHome.issueKey('receipt-pix-lia')));
    await settle(tester);
    expect(find.byType(NewInvoiceForm), findsOneWidget);
    await tester.tap(find.byKey(NewInvoiceForm.profileKey('Pomar Digital')));
    await settle(tester);
    await tester.tap(find.byKey(NewInvoiceForm.saveKey));
    await settle(tester);
    expect(find.text(l10n.newInvoiceSavedToast), findsOneWidget);
    expect(find.byKey(CompanyHome.issueKey('receipt-pix-lia')), findsNothing);
  });

  testWidgets('Início Consolidado splits the total and opens a transfer', (
    tester,
  ) async {
    final app = await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
    );
    await pickScope(tester, EntityScope.consolidated);

    expect(find.byType(ConsolidatedHome), findsOneWidget);
    expect(find.byKey(HomeScreen.alertsKey), findsOneWidget);
    expect(find.text(l10n.transferProLabore), findsOneWidget);

    await tester.tap(
      find.byKey(ConsolidatedHome.transferKey('transfer-prolabore')),
    );
    await settle(tester);
    expect(app.location, AppRoutes.transfer('transfer-prolabore'));
    expect(find.byType(TransferDetailScreen), findsOneWidget);
  });

  testWidgets('the paused banner resumes payments', (tester) async {
    final app = await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
    );
    final pausing = app
        .read(automationControllerProvider.notifier)
        .setPaused(paused: true);
    await settle(tester);
    expect(await pausing, isNull);

    expect(find.text(l10n.automationPausedTitle), findsOneWidget);
    await tester.tap(find.byKey(PausedBanner.resumeKey));
    await settle(tester);

    expect(find.text(l10n.automationPausedTitle), findsNothing);
  });

  testWidgets('a failed resume says why and keeps the banner', (tester) async {
    final automation = MockAutomationRepository();
    when(automation.status)
        .thenAnswer((_) async => Ok(AutomationStatus(pausedSince: testNow)));
    when(automation.resume)
        .thenAnswer((_) async => const Err(NetworkFailure()));
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
      overrides: [automationRepositoryProvider.overrideWithValue(automation)],
    );

    await tester.tap(find.byKey(PausedBanner.resumeKey));
    await settle(tester);

    expect(find.text(l10n.errorNetwork), findsOneWidget);
    expect(find.text(l10n.automationPausedTitle), findsOneWidget);
  });

  testWidgets('a falling forecast shows once', (tester) async {
    final home = MockHomeRepository();
    when(home.personal).thenAnswer(
      (_) async => Ok(
        PersonalSummary(
          balance: const Money(10_000),
          sync: SyncInfo(accountCount: 1, syncedAt: testNow),
          reserve: null,
          forecast: const CashForecast(
            from: testToday,
            balances: [Money(10_000), Money(5_000), Money(1_000)],
            floor: Money(0),
          ),
          budgets: const [],
          alerts: const [],
        ),
      ),
    );
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
      overrides: [homeRepositoryProvider.overrideWithValue(home)],
    );

    expect(
      find.text(l10n.forecastAt(testToday.addDays(2).dayMonth)),
      findsNothing,
    );
  });

  testWidgets('a failed load retries, a failed action says why', (
    tester,
  ) async {
    final home = MockHomeRepository();
    when(home.personal).thenAnswer((_) async => const Err(ServerFailure()));
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
      overrides: [homeRepositoryProvider.overrideWithValue(home)],
    );
    expect(find.text(l10n.errorServer), findsOneWidget);

    final company = CompanySummary(
      cash: const Money(100_000),
      sync: SyncInfo(accountCount: 1, syncedAt: testNow),
      billed: const Money(0),
      invoiceCount: 0,
      dasEstimate: const Money(0),
      dasDue: testToday.addDays(10),
      inss: TaxEstimate(amount: const Money(55_000), due: testToday.addDays(5)),
      drafts: const [
        InvoiceDraft(
          id: 'draft-pomar',
          customer: 'Cliente Exemplo',
          amount: Money(50_000),
          recurring: false,
          issueOn: testToday,
        ),
      ],
      unbilled: const [],
    );
    when(home.company).thenAnswer((_) async => Ok(company));
    when(() => home.approveDraft('draft-pomar'))
        .thenAnswer((_) async => const Err(NetworkFailure()));
    await tester.tap(find.byKey(CdErrorState.retryKey));
    await settle(tester);
    await pickScope(tester, EntityScope.company);
    expect(find.text(l10n.inssEstimated), findsOneWidget);
    await tester.tap(find.byKey(CompanyHome.approveKey('draft-pomar')));
    await settle(tester);

    expect(find.text(l10n.errorNetwork), findsOneWidget);
  });

  testWidgets('the draft editor retries, checks the form and says why', (
    tester,
  ) async {
    final home = MockHomeRepository();
    const detail = InvoiceDraftDetail(
      id: 'draft-pomar',
      customer: 'Cliente Exemplo',
      description: 'Consultoria',
      amount: Money(50_000),
      issueOn: testToday,
    );
    final company = CompanySummary(
      cash: const Money(100_000),
      sync: SyncInfo(accountCount: 1, syncedAt: testNow),
      billed: const Money(0),
      invoiceCount: 0,
      dasEstimate: const Money(0),
      dasDue: testToday.addDays(10),
      inss: TaxEstimate(amount: const Money(55_000), due: testToday.addDays(5)),
      drafts: const [
        InvoiceDraft(
          id: 'draft-pomar',
          customer: 'Cliente Exemplo',
          amount: Money(50_000),
          recurring: false,
          issueOn: testToday,
        ),
      ],
      unbilled: const [],
    );
    var loads = 0;
    when(home.company).thenAnswer((_) async => Ok(company));
    when(() => home.invoiceDraft('draft-pomar')).thenAnswer(
      (_) async =>
          loads++ == 0 ? const Err(NetworkFailure()) : const Ok(detail),
    );
    when(
      () => home.updateDraft(
        'draft-pomar',
        const InvoiceDraftEdit(customer: 'Outro Cliente'),
      ),
    ).thenAnswer((_) async => const Err(ServerFailure()));
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
      overrides: [homeRepositoryProvider.overrideWithValue(home)],
    );
    await pickScope(tester, EntityScope.company);

    await tester.tap(find.byKey(CompanyHome.editKey('draft-pomar')));
    await settle(tester);
    expect(find.text(l10n.errorNetwork), findsOneWidget);
    await tester.tap(find.byKey(CdErrorState.retryKey).last);
    await settle(tester);

    final customer = find.descendant(
      of: find.byKey(InvoiceDraftEditor.customerKey),
      matching: find.byType(EditableText),
    );
    await tester.enterText(customer, '  ');
    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);
    expect(find.text(l10n.draftCustomerMissing), findsOneWidget);

    await tester.tap(find.byKey(InvoiceDraftEditor.issueOnKey));
    await settle(tester);
    final labels = MaterialLocalizations.of(
      tester.element(find.byType(DatePickerDialog)),
    );
    await tester.tap(find.text(labels.cancelButtonLabel));
    await settle(tester);
    await tester.tap(find.byKey(InvoiceDraftEditor.issueOnKey));
    await settle(tester);
    await tester.tap(find.text(labels.okButtonLabel));
    await settle(tester);

    await tester.enterText(customer, 'Outro Cliente');
    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);
    expect(find.byKey(InvoiceDraftEditor.errorKey), findsOneWidget);
    expect(find.text(l10n.errorServer), findsOneWidget);
    expect(
      draftProblemMessage(l10n, InvoiceDraftProblem.descriptionMissing),
      l10n.draftDescriptionMissing,
    );
    expect(
      draftProblemMessage(l10n, InvoiceDraftProblem.amountMissing),
      l10n.draftAmountMissing,
    );
  });

  testWidgets('pulling Início refetches every card and waits for them', (
    tester,
  ) async {
    registerFallbackValue(EntityScope.personal);
    registerFallbackValue(InsightPeriod.month);
    final clock = FixedClock(testNow);
    final homeFake = FakeHomeRepository(clock, latency: Duration.zero);
    final insightsFake = FakeInsightsRepository(clock, latency: Duration.zero);
    final home = MockHomeRepository();
    final insights = MockInsightsRepository();
    Completer<void>? hold;
    when(home.personal).thenAnswer((_) => homeFake.personal());
    when(() => insights.overview(any(), any())).thenAnswer((call) async {
      await hold?.future;
      return await insightsFake.overview(
        call.positionalArguments[0] as EntityScope,
        call.positionalArguments[1] as InsightPeriod,
      );
    });
    when(() => insights.installments(any()))
        .thenAnswer((_) => insightsFake.installments(EntityScope.personal));
    when(() => insights.subscriptions(any()))
        .thenAnswer((_) => insightsFake.subscriptions(EntityScope.personal));
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
      overrides: [
        homeRepositoryProvider.overrideWithValue(home),
        insightsRepositoryProvider.overrideWithValue(insights),
      ],
    );
    await tester.tap(find.byKey(HomeSpendCard.periodKey(InsightPeriod.year)));
    await settle(tester);
    verify(home.personal).called(1);
    verify(() => insights.overview(any(), InsightPeriod.month)).called(1);
    verify(() => insights.overview(any(), InsightPeriod.year)).called(1);
    verify(() => insights.installments(any())).called(1);
    verify(() => insights.subscriptions(any())).called(1);

    hold = Completer<void>();
    await tester.fling(find.byType(HomeScroll), const Offset(0, 3000), 1000);
    for (var frame = 0; frame < 10; frame++) {
      await tester.pump(const Duration(milliseconds: 100));
    }

    verify(home.personal).called(1);
    verify(() => insights.overview(any(), InsightPeriod.year)).called(1);
    verify(() => insights.installments(any())).called(1);
    verify(() => insights.subscriptions(any())).called(1);
    expect(find.byType(RefreshProgressIndicator), findsOneWidget);

    hold.complete();
    await settle(tester);
    expect(find.byType(RefreshProgressIndicator), findsNothing);
    verifyNever(() => insights.overview(any(), InsightPeriod.month));
  });

  testWidgets('an empty alerts sheet says so', (tester) async {
    late BuildContext context;
    await tester.pumpApp(
      Builder(
        builder: (inner) {
          context = inner;
          return const SizedBox();
        },
      ),
    );

    showAlertsSheet(context, const []).ignore();
    await tester.pumpAndSettle();

    expect(find.text(l10n.alertsEmpty), findsOneWidget);
  });

  testWidgets('relative days and month names read in Portuguese', (
    tester,
  ) async {
    late BuildContext context;
    await tester.pumpApp(
      Builder(
        builder: (inner) {
          context = inner;
          return const SizedBox();
        },
      ),
    );

    expect(relativeDay(l10n, testToday, testToday), l10n.relativeToday);
    expect(
      relativeDay(l10n, testToday.addDays(-1), testToday),
      l10n.relativeYesterday,
    );
    expect(relativeDay(l10n, testToday.addDays(-3), testToday), '05/10');
    expect(capitalized(monthName(context, testToday)), 'Outubro');
    expect(monthShort(context, testToday), startsWith('out'));
    expect(capitalized(''), '');
    expect(
      BudgetCategory.values
          .map(
            (c) => budgetCategoryLabel(
              l10n,
              BudgetSummary(
                category: c,
                spent: const Money(0),
                limit: const Money(0),
                name: 'pets',
              ),
            ),
          )
          .toSet(),
      hasLength(BudgetCategory.values.length),
    );
  });
}
