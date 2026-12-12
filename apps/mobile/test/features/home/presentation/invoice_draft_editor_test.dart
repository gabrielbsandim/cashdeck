import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/money/money_format.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/company_home.dart';
import 'package:cashdeck/features/home/presentation/invoice_draft_editor.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/app_harness.dart';
import '../../../support/builders.dart';
import '../../../support/mocks.dart';
import '../../../support/pump_app.dart';

const double _homeHeight = 6200;

const _usd = Money(239900, currency: 'USD');
const _stored = Money(1205815);
const _serverMessage =
    'A foreign currency invoice needs its BRL total before issuing.';

const _foreign = InvoiceDraftDetail(
  id: 'draft-usd',
  customer: 'Cliente Exemplo',
  description: 'Consultoria',
  amount: _usd,
  issueOn: testToday,
  brlTotal: _stored,
);

const _brl = InvoiceDraftDetail(
  id: 'draft-brl',
  customer: 'Cliente Exemplo',
  description: 'Consultoria',
  amount: Money(50000),
  issueOn: testToday,
);

CompanySummary _company(InvoiceDraftDetail draft) => CompanySummary(
  cash: const Money(100000),
  sync: SyncInfo(accountCount: 1, syncedAt: testNow),
  billed: const Money(0),
  invoiceCount: 0,
  dasEstimate: const Money(0),
  dasDue: testToday.addDays(10),
  inss: TaxEstimate(amount: const Money(55000), due: testToday.addDays(5)),
  drafts: [
    InvoiceDraft(
      id: draft.id,
      customer: draft.customer,
      amount: draft.amount,
      recurring: false,
      issueOn: testToday,
    ),
  ],
  unbilled: const [],
);

Finder _field(Key key) =>
    find.descendant(of: find.byKey(key), matching: find.byType(EditableText));

String _text(WidgetTester tester, Key key) =>
    tester.widget<EditableText>(_field(key)).controller.text;

Future<MockHomeRepository> _open(
  WidgetTester tester,
  InvoiceDraftDetail draft,
) async {
  registerFallbackValue(const InvoiceDraftEdit());
  final home = MockHomeRepository();
  final company = _company(draft);
  when(home.company).thenAnswer((_) async => Ok(company));
  when(() => home.invoiceDraft(draft.id)).thenAnswer((_) async => Ok(draft));
  when(() => home.updateDraft(any(), any()))
      .thenAnswer((_) async => Ok(company));
  when(() => home.approveDraft(draft.id))
      .thenAnswer((_) async => const Err(ValidationFailure(_serverMessage)));
  await pumpRoute(
    tester,
    AppRoutes.home,
    screenHeight: _homeHeight,
    overrides: [homeRepositoryProvider.overrideWithValue(home)],
  );
  await pickScope(tester, EntityScope.company);
  await tester.tap(find.byKey(CompanyHome.editKey(draft.id)));
  await settle(tester);
  return home;
}

InvoiceDraftEdit _savedEdit(MockHomeRepository home) =>
    verify(() => home.updateDraft(any(), captureAny())).captured.single
        as InvoiceDraftEdit;

void main() {
  testWidgets('a foreign draft shows its stored BRL total', (tester) async {
    await _open(tester, _foreign);

    expect(find.byKey(InvoiceDraftEditor.brlTotalKey), findsOneWidget);
    expect(
      _text(tester, InvoiceDraftEditor.brlTotalKey),
      MoneyFormat.digits(_stored),
    );
    expect(find.text(l10n.draftBrlTotal), findsOneWidget);
    expect(find.text(l10n.draftBrlTotalRetype), findsNothing);
  });

  testWidgets('a typed BRL total is saved with the edit', (tester) async {
    final home = await _open(tester, _foreign);

    await tester.enterText(_field(InvoiceDraftEditor.brlTotalKey), '1300000');
    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);

    expect(_savedEdit(home), const InvoiceDraftEdit(brlTotal: Money(1300000)));
  });

  testWidgets('changing the amount empties the BRL total and asks to retype', (
    tester,
  ) async {
    final home = await _open(tester, _foreign);

    await tester.enterText(_field(InvoiceDraftEditor.amountKey), '250000');
    await settle(tester);

    expect(
      _text(tester, InvoiceDraftEditor.brlTotalKey),
      isNot(MoneyFormat.digits(_stored)),
    );
    expect(find.text(l10n.draftBrlTotalRetype), findsOneWidget);

    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);

    expect(
      _savedEdit(home),
      const InvoiceDraftEdit(amount: Money(250000, currency: 'USD')),
    );
  });

  testWidgets('a new amount and a retyped total travel together', (
    tester,
  ) async {
    final home = await _open(tester, _foreign);

    await tester.enterText(_field(InvoiceDraftEditor.amountKey), '250000');
    await settle(tester);
    await tester.enterText(_field(InvoiceDraftEditor.brlTotalKey), '1300000');
    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);

    expect(
      _savedEdit(home),
      const InvoiceDraftEdit(
        amount: Money(250000, currency: 'USD'),
        brlTotal: Money(1300000),
      ),
    );
  });

  testWidgets('restoring the amount brings the stored BRL total back', (
    tester,
  ) async {
    await _open(tester, _foreign);

    await tester.enterText(_field(InvoiceDraftEditor.amountKey), '250000');
    await settle(tester);
    await tester.enterText(_field(InvoiceDraftEditor.amountKey), '239900');
    await settle(tester);

    expect(
      _text(tester, InvoiceDraftEditor.brlTotalKey),
      MoneyFormat.digits(_stored),
    );
    expect(find.text(l10n.draftBrlTotalRetype), findsNothing);
  });

  testWidgets('a BRL draft has no BRL total field and sends none', (
    tester,
  ) async {
    final home = await _open(tester, _brl);

    expect(find.byKey(InvoiceDraftEditor.brlTotalKey), findsNothing);

    await tester.enterText(_field(InvoiceDraftEditor.amountKey), '70000');
    await tester.tap(find.byKey(InvoiceDraftEditor.saveKey));
    await settle(tester);

    final edit = _savedEdit(home);
    expect(edit.amount, const Money(70000));
    expect(edit.brlTotal, isNull);
  });

  testWidgets(
    'approving a foreign draft without a total shows the server text',
    (tester) async {
      final home = MockHomeRepository();
      final company = _company(_foreign);
      when(home.company).thenAnswer((_) async => Ok(company));
      when(
        () => home.approveDraft('draft-usd'),
      ).thenAnswer((_) async => const Err(ValidationFailure(_serverMessage)));
      await pumpRoute(
        tester,
        AppRoutes.home,
        screenHeight: _homeHeight,
        overrides: [homeRepositoryProvider.overrideWithValue(home)],
      );
      await pickScope(tester, EntityScope.company);

      await tester.tap(find.byKey(CompanyHome.approveKey('draft-usd')));
      await settle(tester);

      expect(find.text(_serverMessage), findsOneWidget);
    },
  );
}
