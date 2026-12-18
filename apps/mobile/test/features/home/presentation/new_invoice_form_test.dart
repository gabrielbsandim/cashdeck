import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/money/money_format.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/company_home.dart';
import 'package:cashdeck/features/home/presentation/new_invoice_form.dart';
import 'package:cashdeck/features/invoices/domain/issuer_setup.dart';
import 'package:cashdeck/features/invoices/invoices_providers.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../../support/app_harness.dart';
import '../../../support/builders.dart';
import '../../../support/mocks.dart';
import '../../../support/pump_app.dart';

const double _homeHeight = 6200;

const _serverMessage = 'The client address is incomplete.';

final CompanySummary _company = _companyWith(null);

CompanySummary _companyWith(UnbilledReceipt? receipt) => CompanySummary(
  cash: const Money(100000),
  sync: SyncInfo(accountCount: 1, syncedAt: testNow),
  billed: const Money(0),
  invoiceCount: 0,
  dasEstimate: const Money(0),
  dasDue: testToday.addDays(10),
  inss: TaxEstimate(amount: const Money(55000), due: testToday.addDays(5)),
  drafts: const [],
  unbilled: [?receipt],
);

const _received = UnbilledReceipt(
  id: 'receipt-1',
  payer: 'Pix recebido',
  amount: Money(1205815),
  receivedOn: CalendarDate(2026, 9, 30),
);

Finder _field(Key key) =>
    find.descendant(of: find.byKey(key), matching: find.byType(EditableText));

String _text(WidgetTester tester, Key key) =>
    tester.widget<EditableText>(_field(key)).controller.text;

Future<void> _type(WidgetTester tester, Key key, String text) async {
  await tester.enterText(_field(key), text);
  await tester.pump();
}

Future<void> _pickCurrency(WidgetTester tester, String code) async {
  await tester.tap(
    find.descendant(
      of: find.byKey(NewInvoiceForm.currencyKey),
      matching: find.text(code),
    ),
  );
  await settle(tester);
}

final class _MockIssuerRepository extends Mock implements IssuerRepository;

const _harbor = InvoiceClientProfile(
  customer: 'Harbor Labs',
  country: 'US',
  address: ClientAddress(
    street: 'Market Street',
    number: '100',
    district: 'Financial District',
    city: 'San Francisco',
    state: 'CA',
    postalCode: '94105',
  ),
  description: 'Software development services',
  serviceCode: '1.03',
  amount: Money(239900, currency: 'USD'),
);

const _pomar = InvoiceClientProfile(
  customer: 'Pomar Digital',
  country: 'BR',
  description: 'Desenvolvimento de software',
  serviceCode: '1.05',
  amount: Money(800000),
);

Future<void> _pickProfile(WidgetTester tester, String customer) async {
  await tester.tap(find.byKey(NewInvoiceForm.profileKey(customer)));
  await settle(tester);
}

Future<MockHomeRepository> _open(
  WidgetTester tester, {
  UnbilledReceipt? receipt,
  IssuerRepository? issuer,
  Result<List<InvoiceClientProfile>> profiles = const Ok([]),
}) async {
  registerFallbackValue(
    const NewInvoiceDraft(
      customer: '',
      country: 'BR',
      description: '',
      serviceCode: '',
      amount: Money(0),
      competence: YearMonth(2026, 10),
      issueOn: testToday,
    ),
  );
  final home = MockHomeRepository();
  when(home.company).thenAnswer((_) async => Ok(_companyWith(receipt)));
  when(() => home.createDraft(any())).thenAnswer((_) async => Ok(_company));
  when(home.invoiceClients).thenAnswer((_) async => profiles);
  await pumpRoute(
    tester,
    AppRoutes.home,
    screenHeight: _homeHeight,
    overrides: [
      homeRepositoryProvider.overrideWithValue(home),
      if (issuer != null) issuerRepositoryProvider.overrideWithValue(issuer),
    ],
  );
  await pickScope(tester, EntityScope.company);
  await tester.tap(
    find.byKey(
      receipt == null
          ? CompanyHome.newInvoiceKey
          : CompanyHome.issueKey(receipt.id),
    ),
  );
  await settle(tester);
  return home;
}

Future<void> _fillExport(WidgetTester tester) async {
  await _type(tester, NewInvoiceForm.customerKey, 'Harbor Labs');
  await _type(tester, NewInvoiceForm.countryKey, 'us');
  await _type(tester, NewInvoiceForm.addressKey('street'), 'Market Street');
  await _type(tester, NewInvoiceForm.addressKey('number'), '100');
  await _type(
    tester,
    NewInvoiceForm.addressKey('district'),
    'Financial District',
  );
  await _type(tester, NewInvoiceForm.addressKey('city'), 'San Francisco');
  await _type(tester, NewInvoiceForm.addressKey('state'), 'CA');
  await _type(tester, NewInvoiceForm.addressKey('postalCode'), '94105');
  await _type(
    tester,
    NewInvoiceForm.descriptionKey,
    'Software development services',
  );
  await _type(tester, NewInvoiceForm.amountKey, '239900');
  await _pickCurrency(tester, 'USD');
  await _type(tester, NewInvoiceForm.brlTotalKey, '1205815');
}

Future<void> _save(WidgetTester tester) async {
  await tester.tap(find.byKey(NewInvoiceForm.saveKey));
  await settle(tester);
}

String _error(WidgetTester tester) =>
    tester.widget<Text>(find.byKey(NewInvoiceForm.errorKey)).data!;

void main() {
  testWidgets('the company home offers a new invoice with no drafts', (
    tester,
  ) async {
    final home = MockHomeRepository();
    when(home.company).thenAnswer((_) async => Ok(_company));
    await pumpRoute(
      tester,
      AppRoutes.home,
      screenHeight: _homeHeight,
      overrides: [homeRepositoryProvider.overrideWithValue(home)],
    );
    await pickScope(tester, EntityScope.company);

    expect(find.byKey(CompanyHome.newInvoiceKey), findsOneWidget);
    expect(find.text(l10n.newInvoiceAction), findsOneWidget);
  });

  testWidgets('the form opens for a BR invoice with the issuer service code', (
    tester,
  ) async {
    await _open(tester);

    expect(find.byType(NewInvoiceForm), findsOneWidget);
    expect(find.text(l10n.newInvoiceTitle), findsOneWidget);
    expect(_text(tester, NewInvoiceForm.serviceCodeKey), '1.07');
    expect(_text(tester, NewInvoiceForm.countryKey), '');
    expect(find.byKey(NewInvoiceForm.addressKey('street')), findsNothing);
    expect(find.byKey(NewInvoiceForm.brlTotalKey), findsNothing);
    expect(find.text(l10n.newInvoiceCompetence('10/2026')), findsOneWidget);
    expect(find.text(l10n.draftIssueOn(testToday.display)), findsOneWidget);
  });

  testWidgets('a foreign country shows the address fields, BR hides them', (
    tester,
  ) async {
    await _open(tester);

    await _type(tester, NewInvoiceForm.countryKey, 'us');

    for (final field in [
      'street',
      'number',
      'complement',
      'district',
      'city',
      'state',
      'postalCode',
    ]) {
      expect(find.byKey(NewInvoiceForm.addressKey(field)), findsOneWidget);
    }

    await _type(tester, NewInvoiceForm.countryKey, ' br ');

    expect(find.byKey(NewInvoiceForm.addressKey('street')), findsNothing);
  });

  testWidgets('the BRL total follows the currency and starts empty again', (
    tester,
  ) async {
    await _open(tester);

    await _pickCurrency(tester, 'USD');
    expect(find.byKey(NewInvoiceForm.brlTotalKey), findsOneWidget);
    await _type(tester, NewInvoiceForm.brlTotalKey, '500000');
    expect(
      _text(tester, NewInvoiceForm.brlTotalKey),
      MoneyFormat.digits(const Money(500000)),
    );

    await _pickCurrency(tester, 'BRL');
    expect(find.byKey(NewInvoiceForm.brlTotalKey), findsNothing);

    await _pickCurrency(tester, 'USD');
    expect(find.byKey(NewInvoiceForm.brlTotalKey), findsOneWidget);
    expect(
      _text(tester, NewInvoiceForm.brlTotalKey),
      MoneyFormat.digits(const Money(0)),
    );

    await _pickCurrency(tester, 'EUR');
    expect(find.byKey(NewInvoiceForm.brlTotalKey), findsOneWidget);
  });

  testWidgets('a BRL total dropped by a currency round trip is not sent', (
    tester,
  ) async {
    final home = await _open(tester);
    await _type(tester, NewInvoiceForm.customerKey, 'Harbor Labs');
    await _type(tester, NewInvoiceForm.descriptionKey, 'Design services');
    await _type(tester, NewInvoiceForm.amountKey, '90000');
    await _pickCurrency(tester, 'USD');
    await _type(tester, NewInvoiceForm.brlTotalKey, '500000');
    await _pickCurrency(tester, 'BRL');
    await _pickCurrency(tester, 'USD');

    await _save(tester);

    final sent =
        verify(() => home.createDraft(captureAny())).captured.single
            as NewInvoiceDraft;
    expect(sent.amount, const Money(90000, currency: 'USD'));
    expect(sent.brlTotal, isNull);
    await waitForToast(tester);
  });

  testWidgets('the service code comes from the issuer, blank if unread', (
    tester,
  ) async {
    final issuer = _MockIssuerRepository();
    when(issuer.setup).thenAnswer(
      (_) async => const Ok(
        IssuerSetup(
          kind: IssuerKind.national,
          city: 'Florianópolis',
          certificateName: null,
          certificateExpiresOn: null,
          municipalRegistration: '123',
          serviceCode: ServiceCode('17.01', 'Consultoria'),
        ),
      ),
    );
    await _open(tester, issuer: issuer);
    expect(_text(tester, NewInvoiceForm.serviceCodeKey), '17.01');
  });

  testWidgets('an unread issuer leaves the service code blank', (tester) async {
    final issuer = _MockIssuerRepository();
    when(issuer.setup).thenAnswer((_) async => const Err(NetworkFailure()));
    await _open(tester, issuer: issuer);
    expect(_text(tester, NewInvoiceForm.serviceCodeKey), '');
  });

  testWidgets('a blank service code is refused and nothing is sent', (
    tester,
  ) async {
    final home = await _open(tester);
    await _type(tester, NewInvoiceForm.customerKey, 'Northwind Studio');
    await _type(tester, NewInvoiceForm.descriptionKey, 'Design services');
    await _type(tester, NewInvoiceForm.amountKey, '90000');
    await _type(tester, NewInvoiceForm.serviceCodeKey, '');

    await _save(tester);

    expect(_error(tester), l10n.newInvoiceServiceCodeMissing);
    expect(find.byType(NewInvoiceForm), findsOneWidget);
    verifyNever(() => home.createDraft(any()));
  });

  testWidgets('a partial address is refused and nothing is sent', (
    tester,
  ) async {
    final home = await _open(tester);
    await _type(tester, NewInvoiceForm.customerKey, 'Harbor Labs');
    await _type(tester, NewInvoiceForm.countryKey, 'us');
    await _type(tester, NewInvoiceForm.addressKey('street'), 'Market Street');
    await _type(tester, NewInvoiceForm.descriptionKey, 'Design services');
    await _type(tester, NewInvoiceForm.amountKey, '90000');

    await _save(tester);

    expect(_error(tester), l10n.newInvoiceAddressIncomplete);
    verifyNever(() => home.createDraft(any()));
  });

  testWidgets('a blank customer, description or amount is refused', (
    tester,
  ) async {
    final home = await _open(tester);

    await _save(tester);
    expect(_error(tester), l10n.draftCustomerMissing);

    await _type(tester, NewInvoiceForm.customerKey, 'Northwind Studio');
    await _save(tester);
    expect(_error(tester), l10n.draftDescriptionMissing);

    await _type(tester, NewInvoiceForm.descriptionKey, 'Design services');
    await _save(tester);
    expect(_error(tester), l10n.draftAmountMissing);

    verifyNever(() => home.createDraft(any()));
  });

  testWidgets('an invalid country is refused with its message', (tester) async {
    final home = await _open(tester);
    await _type(tester, NewInvoiceForm.customerKey, 'Harbor Labs');
    await _type(tester, NewInvoiceForm.countryKey, 'usa');

    await _save(tester);

    expect(_error(tester), l10n.newInvoiceCountryInvalid);
    verifyNever(() => home.createDraft(any()));
  });

  testWidgets('a complete USD export is created, closes and toasts', (
    tester,
  ) async {
    final home = await _open(tester);
    await _fillExport(tester);

    await _save(tester);

    final sent =
        verify(() => home.createDraft(captureAny())).captured.single
            as NewInvoiceDraft;
    expect(
      sent,
      const NewInvoiceDraft(
        customer: 'Harbor Labs',
        country: 'US',
        address: ClientAddress(
          street: 'Market Street',
          number: '100',
          district: 'Financial District',
          city: 'San Francisco',
          state: 'CA',
          postalCode: '94105',
        ),
        description: 'Software development services',
        serviceCode: '1.07',
        amount: Money(239900, currency: 'USD'),
        brlTotal: Money(1205815),
        competence: YearMonth(2026, 10),
        issueOn: CalendarDate(2026, 10, 8),
      ),
    );
    expect(find.byType(NewInvoiceForm), findsNothing);
    expect(find.text(l10n.newInvoiceSavedToast), findsOneWidget);
    await waitForToast(tester);
  });

  testWidgets('a blank country is sent blank, without address or BRL total', (
    tester,
  ) async {
    final home = await _open(tester);
    await _type(tester, NewInvoiceForm.customerKey, '  Northwind Studio ');
    await _type(tester, NewInvoiceForm.descriptionKey, ' Design services ');
    await _type(tester, NewInvoiceForm.amountKey, '90000');

    await _save(tester);

    final sent =
        verify(() => home.createDraft(captureAny())).captured.single
            as NewInvoiceDraft;
    expect(
      sent,
      const NewInvoiceDraft(
        customer: 'Northwind Studio',
        country: '',
        description: 'Design services',
        serviceCode: '1.07',
        amount: Money(90000),
        competence: YearMonth(2026, 10),
        issueOn: CalendarDate(2026, 10, 8),
      ),
    );
    await waitForToast(tester);
  });

  testWidgets('a refused creation keeps the sheet and shows the message', (
    tester,
  ) async {
    final home = await _open(tester);
    when(() => home.createDraft(any()))
        .thenAnswer((_) async => const Err(ValidationFailure(_serverMessage)));
    await _fillExport(tester);

    await _save(tester);

    expect(_error(tester), _serverMessage);
    expect(find.byType(NewInvoiceForm), findsOneWidget);
    expect(find.text(l10n.newInvoiceSavedToast), findsNothing);
    verify(() => home.createDraft(any())).called(1);
  });

  testWidgets('no invoiced client shows no profile', (tester) async {
    await _open(tester);
    expect(find.text(l10n.newInvoiceProfiles), findsNothing);
  });

  testWidgets('an unread client list leaves the form to be typed', (
    tester,
  ) async {
    await _open(tester, profiles: const Err(NetworkFailure()));
    expect(find.text(l10n.newInvoiceProfiles), findsNothing);
    expect(find.byKey(NewInvoiceForm.customerKey), findsOneWidget);
  });

  testWidgets(
    'a past export client fills the form, the BRL total stays empty',
    (tester) async {
      final home = await _open(tester, profiles: const Ok([_harbor, _pomar]));
      expect(find.text(l10n.newInvoiceProfiles), findsOneWidget);
      expect(
        find.byKey(NewInvoiceForm.profileKey('Pomar Digital')),
        findsOneWidget,
      );

      await _pickProfile(tester, 'Harbor Labs');

      expect(_text(tester, NewInvoiceForm.customerKey), 'Harbor Labs');
      expect(_text(tester, NewInvoiceForm.countryKey), 'US');
      expect(
        _text(tester, NewInvoiceForm.addressKey('street')),
        'Market Street',
      );
      expect(_text(tester, NewInvoiceForm.addressKey('complement')), '');
      expect(_text(tester, NewInvoiceForm.serviceCodeKey), '1.03');
      expect(
        _text(tester, NewInvoiceForm.amountKey),
        MoneyFormat.digits(const Money(239900)),
      );
      expect(
        _text(tester, NewInvoiceForm.brlTotalKey),
        MoneyFormat.digits(const Money(0)),
      );

      await _type(tester, NewInvoiceForm.brlTotalKey, '1205815');
      await _save(tester);

      final sent =
          verify(() => home.createDraft(captureAny())).captured.single
              as NewInvoiceDraft;
      expect(
        sent,
        NewInvoiceDraft(
          customer: 'Harbor Labs',
          country: 'US',
          address: _harbor.address,
          description: 'Software development services',
          serviceCode: '1.03',
          amount: const Money(239900, currency: 'USD'),
          brlTotal: const Money(1205815),
          competence: const YearMonth(2026, 10),
          issueOn: const CalendarDate(2026, 10, 8),
        ),
      );
      await waitForToast(tester);
    },
  );

  testWidgets('a BR client after an export clears the export fields', (
    tester,
  ) async {
    final home = await _open(tester, profiles: const Ok([_harbor, _pomar]));
    await _pickProfile(tester, 'Harbor Labs');
    await _type(tester, NewInvoiceForm.brlTotalKey, '1205815');

    await _pickProfile(tester, 'Pomar Digital');

    expect(find.byKey(NewInvoiceForm.addressKey('street')), findsNothing);
    expect(find.byKey(NewInvoiceForm.brlTotalKey), findsNothing);
    expect(
      _text(tester, NewInvoiceForm.amountKey),
      MoneyFormat.digits(const Money(0)),
    );

    await _pickProfile(tester, 'Harbor Labs');
    expect(
      _text(tester, NewInvoiceForm.brlTotalKey),
      MoneyFormat.digits(const Money(0)),
    );
    await _pickProfile(tester, 'Pomar Digital');
    await _type(tester, NewInvoiceForm.amountKey, '750000');
    await _save(tester);

    final sent =
        verify(() => home.createDraft(captureAny())).captured.single
            as NewInvoiceDraft;
    expect(
      sent,
      const NewInvoiceDraft(
        customer: 'Pomar Digital',
        country: 'BR',
        description: 'Desenvolvimento de software',
        serviceCode: '1.05',
        amount: Money(750000),
        competence: YearMonth(2026, 10),
        issueOn: CalendarDate(2026, 10, 8),
      ),
    );
    await waitForToast(tester);
  });

  testWidgets('picking a client again drops the BRL total typed for it', (
    tester,
  ) async {
    final home = await _open(tester, profiles: const Ok([_harbor]));
    await _pickProfile(tester, 'Harbor Labs');
    await _type(tester, NewInvoiceForm.brlTotalKey, '1205815');

    await _pickProfile(tester, 'Harbor Labs');

    expect(
      _text(tester, NewInvoiceForm.brlTotalKey),
      MoneyFormat.digits(const Money(0)),
    );
    await _save(tester);
    final sent =
        verify(() => home.createDraft(captureAny())).captured.single
            as NewInvoiceDraft;
    expect(sent.brlTotal, isNull);
    await waitForToast(tester);
  });

  group('from a receipt', () {
    String amount(WidgetTester tester) =>
        _text(tester, NewInvoiceForm.amountKey);
    String brlTotal(WidgetTester tester) =>
        _text(tester, NewInvoiceForm.brlTotalKey);
    final received = MoneyFormat.digits(_received.amount);
    final zero = MoneyFormat.digits(const Money(0));

    testWidgets('an export bills the BRL received and links the receipt', (
      tester,
    ) async {
      final home = await _open(
        tester,
        receipt: _received,
        profiles: const Ok([_harbor, _pomar]),
      );
      expect(amount(tester), received);
      expect(find.text(l10n.newInvoiceCompetence('09/2026')), findsOneWidget);

      await _pickProfile(tester, 'Harbor Labs');
      expect(amount(tester), MoneyFormat.digits(const Money(239900)));
      expect(brlTotal(tester), received);
      await _save(tester);

      final sent =
          verify(() => home.createDraft(captureAny())).captured.single
              as NewInvoiceDraft;
      expect(sent.amount, const Money(239900, currency: 'USD'));
      expect(sent.brlTotal, _received.amount);
      expect(sent.receiptId, 'receipt-1');
      expect(sent.competence, const YearMonth(2026, 9));
      await waitForToast(tester);
    });

    testWidgets('a BR client bills the amount received, not its last one', (
      tester,
    ) async {
      await _open(
        tester,
        receipt: _received,
        profiles: const Ok([_harbor, _pomar]),
      );
      await _pickProfile(tester, 'Pomar Digital');
      expect(amount(tester), received);
    });

    testWidgets('changing the currency moves the BRL received', (tester) async {
      await _open(tester, receipt: _received);

      await _pickCurrency(tester, 'USD');
      expect(amount(tester), zero);
      expect(brlTotal(tester), received);

      await _type(tester, NewInvoiceForm.amountKey, '239900');
      await _pickCurrency(tester, 'EUR');
      expect(amount(tester), MoneyFormat.digits(const Money(239900)));
      expect(brlTotal(tester), received);

      await _pickCurrency(tester, 'BRL');
      expect(amount(tester), received);
    });

    testWidgets('a foreign receipt fills no amount', (tester) async {
      await _open(
        tester,
        receipt: const UnbilledReceipt(
          id: 'receipt-usd',
          payer: 'Harbor Labs',
          amount: Money(239900, currency: 'USD'),
          receivedOn: CalendarDate(2026, 10, 1),
        ),
      );
      expect(amount(tester), zero);
    });
  });

  testWidgets('an export in BRL is refused and nothing is sent', (
    tester,
  ) async {
    final home = await _open(tester);
    await _fillExport(tester);
    await _pickCurrency(tester, 'BRL');

    await _save(tester);

    expect(_error(tester), l10n.newInvoiceExportCurrency);
    verifyNever(() => home.createDraft(any()));
  });
}
