import 'package:cashdeck/core/di/core_providers.dart';
import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/time/clock.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/entities/domain/entity_scope.dart';
import 'package:cashdeck/features/home/application/home_use_cases.dart';
import 'package:cashdeck/features/home/data/fake_home_repository.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../support/builders.dart';

const _harborAddress = ClientAddress(
  street: 'Market Street',
  number: '100',
  district: 'Financial District',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
);

NewInvoiceDraft _newDraft({
  String customer = 'Northwind Studio',
  Money amount = const Money(150000, currency: 'USD'),
  Money? brlTotal,
}) => NewInvoiceDraft(
  customer: customer,
  country: 'US',
  address: _harborAddress,
  description: 'Design services',
  serviceCode: '1.07',
  amount: amount,
  brlTotal: brlTotal,
  competence: const YearMonth(2026, 10),
  issueOn: const CalendarDate(2026, 10, 12),
);

void main() {
  late FakeHomeRepository repository;

  setUp(
    () => repository = FakeHomeRepository(
      FixedClock(testNow),
      latency: Duration.zero,
    ),
  );

  T valueOf<T>(Result<T> result) => (result as Ok<T>).value;

  test('loads the summary of each scope', () async {
    final load = LoadHome(repository);

    expect(valueOf(await load(EntityScope.personal)), isA<PersonalSummary>());
    expect(valueOf(await load(EntityScope.company)), isA<CompanySummary>());
    expect(
      valueOf(await load(EntityScope.consolidated)),
      isA<ConsolidatedSummary>(),
    );
  });

  test('the personal forecast dips before the salary arrives', () async {
    final personal = valueOf(await repository.personal());

    expect(personal.forecast.lowest, const Money(1_048_336));
    expect(personal.forecast.lowestDate, const CalendarDate(2026, 11, 4));
    expect(personal.forecast.last, const Money(1_802_836));
    expect(personal.alerts.first, isA<AssistedPaymentAlert>());
    expect(
      (personal.alerts.first as AssistedPaymentAlert).reason,
      'Acima do limite por pagamento, sem confirmação no app',
    );
  });

  test('approving a draft or issuing an invoice clears it once', () async {
    final approve = ApproveInvoiceDraft(repository);
    final issue = IssueInvoiceForReceipt(repository);

    expect(
      [for (final d in valueOf(await approve('draft-pomar')).drafts) d.id],
      ['draft-harbor'],
    );
    expect(valueOf(await issue('receipt-pix-lia')).unbilled, isEmpty);
    expect(
      await approve('draft-pomar'),
      const Err<CompanySummary>(NotFoundFailure()),
    );
    expect(
      await issue('receipt-pix-lia'),
      const Err<CompanySummary>(NotFoundFailure()),
    );
  });

  test(
    'a foreign draft is approved only once its BRL total is typed',
    () async {
      final approve = ApproveInvoiceDraft(repository);

      expect(
        await approve('draft-harbor'),
        const Err<CompanySummary>(
          ValidationFailure(
            'A foreign currency invoice needs its BRL total before issuing.',
          ),
        ),
      );
      await UpdateInvoiceDraft(repository)(
        'draft-harbor',
        const InvoiceDraftEdit(brlTotal: Money(1_205_815)),
      );
      expect(
        [for (final d in valueOf(await approve('draft-harbor')).drafts) d.id],
        ['draft-pomar'],
      );
    },
  );

  test('a draft opens, saves what changed and skips an empty edit', () async {
    final load = LoadInvoiceDraft(repository);
    final update = UpdateInvoiceDraft(repository);
    final draft = valueOf(await load('draft-pomar'));

    expect(draft.customer, 'Pomar Digital');
    final unchanged = valueOf(
      await update('missing', const InvoiceDraftEdit()),
    );
    expect(unchanged.drafts.first.customer, 'Pomar Digital');

    final saved = valueOf(
      await update(
        'draft-pomar',
        const InvoiceDraftEdit(customer: 'Pomar Studio', amount: Money(900)),
      ),
    );
    expect(saved.drafts.first.customer, 'Pomar Studio');
    expect(saved.drafts.first.amount, const Money(900));
    expect(valueOf(await load('draft-pomar')).description, draft.description);
    expect(
      await update('missing', const InvoiceDraftEdit(customer: 'X')),
      const Err<CompanySummary>(NotFoundFailure()),
    );
    expect(
      await load('missing'),
      const Err<InvoiceDraftDetail>(NotFoundFailure()),
    );

    await ApproveInvoiceDraft(repository)('draft-pomar');
    expect(
      await load('draft-pomar'),
      const Err<InvoiceDraftDetail>(NotFoundFailure()),
    );
  });

  test('a created draft shows in the company drafts and opens', () async {
    final create = CreateInvoiceDraft(repository);

    final first = valueOf(
      await create(_newDraft(brlTotal: const Money(780000))),
    );
    final second = valueOf(await create(_newDraft(customer: 'Fjord Works')));

    expect([
      for (final d in first.drafts) d.id,
    ], containsAll(['draft-pomar', 'draft-harbor', 'draft-new-1']));
    expect([for (final d in second.drafts) d.id], contains('draft-new-2'));
    final listed = second.drafts.singleWhere((d) => d.id == 'draft-new-1');
    expect(listed.customer, 'Northwind Studio');
    expect(listed.amount, const Money(150000, currency: 'USD'));
    expect(listed.issueOn, const CalendarDate(2026, 10, 12));

    final opened = valueOf(await LoadInvoiceDraft(repository)('draft-new-1'));
    expect(opened.customer, 'Northwind Studio');
    expect(opened.description, 'Design services');
    expect(opened.amount, const Money(150000, currency: 'USD'));
    expect(opened.brlTotal, const Money(780000));
    expect(
      valueOf(await LoadInvoiceDraft(repository)('draft-new-2')).brlTotal,
      isNull,
    );
  });

  test('a created foreign draft is approved only with its BRL total', () async {
    final create = CreateInvoiceDraft(repository);
    final approve = ApproveInvoiceDraft(repository);
    await create(_newDraft());
    await create(_newDraft(brlTotal: const Money(780000)));

    expect(
      await approve('draft-new-1'),
      const Err<CompanySummary>(
        ValidationFailure(
          'A foreign currency invoice needs its BRL total before issuing.',
        ),
      ),
    );
    expect([
      for (final d in valueOf(await approve('draft-new-2')).drafts) d.id,
    ], isNot(contains('draft-new-2')));
    expect(
      await LoadInvoiceDraft(repository)('draft-new-2'),
      const Err<InvoiceDraftDetail>(NotFoundFailure()),
    );
  });

  test('a created BRL draft is approved without a BRL total', () async {
    await CreateInvoiceDraft(repository)(_newDraft(amount: const Money(90000)));

    expect([
      for (final d in valueOf(
        await ApproveInvoiceDraft(repository)('draft-new-1'),
      ).drafts)
        d.id,
    ], isNot(contains('draft-new-1')));
  });

  test('both backends read the fake summary', () {
    final container = ProviderContainer(
      overrides: [clockProvider.overrideWithValue(FixedClock(testNow))],
    );
    addTearDown(container.dispose);

    expect(container.read(homeRepositoryProvider), isA<FakeHomeRepository>());
    expect(container.read(loadHomeProvider), isA<LoadHome>());
    expect(
      container.read(approveInvoiceDraftProvider),
      isA<ApproveInvoiceDraft>(),
    );
    expect(
      container.read(issueInvoiceForReceiptProvider),
      isA<IssueInvoiceForReceipt>(),
    );
    expect(container.read(loadInvoiceDraftProvider), isA<LoadInvoiceDraft>());
    expect(
      container.read(updateInvoiceDraftProvider),
      isA<UpdateInvoiceDraft>(),
    );
    expect(
      container.read(createInvoiceDraftProvider),
      isA<CreateInvoiceDraft>(),
    );
  });
}
