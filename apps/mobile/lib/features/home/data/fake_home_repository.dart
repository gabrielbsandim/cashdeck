import 'package:cashdeck/core/error/app_failure.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/time/clock.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/home/domain/home_repository.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';

/// Fictional balances around today. Created, edited and approved drafts and
/// issued invoices live in memory for the session.
final class FakeHomeRepository implements HomeRepository {
  new(this._clock, {this.latency = const Duration(milliseconds: 300)});

  final Clock _clock;
  final Duration latency;
  final Set<String> _done = {};
  final Map<String, InvoiceDraftDetail> _saved = {};
  final List<InvoiceDraftDetail> _created = [];

  static const _personalBalance = Money(1_874_230);
  static const _companyCash = Money(4_618_000);

  CalendarDate get _today => CalendarDate.brazilToday(_clock.now());

  Future<void> _wait() => Future<void>.delayed(latency);

  @override
  Future<Result<PersonalSummary>> personal() async {
    await _wait();
    final now = _clock.now();
    const restaurants = BudgetSummary(
      category: BudgetCategory.restaurants,
      spent: Money(62_400),
      limit: Money(60_000),
    );
    return Ok(
      PersonalSummary(
        balance: _personalBalance,
        sync: SyncInfo(
          accountCount: 5,
          syncedAt: now.subtract(const Duration(minutes: 4)),
        ),
        reserve: const ReserveSummary(
          institution: 'Banco Aurora',
          product: 'CDB liquidez diária',
          balance: Money(620_000),
          monthYield: Money(4_812),
          coverDays: 23,
          cdiPercent: 101,
        ),
        forecast: CashForecast.project(
          from: _today,
          start: _personalBalance,
          dailySpend: const Money(8_500),
          days: 30,
          floor: const Money(900_000),
          events: const {
            2: Money(-11_990),
            4: Money(-28_740),
            7: Money(-240_000),
            12: Money(-78_000),
            15: Money(-45_000),
            20: Money(-183_044),
            24: Money(-9_620),
            28: Money(780_000),
          },
        ),
        budgets: const [
          BudgetSummary(
            category: BudgetCategory.transport,
            spent: Money(15_200),
            limit: Money(40_000),
          ),
          BudgetSummary(
            category: BudgetCategory.groceries,
            spent: Money(98_400),
            limit: Money(120_000),
          ),
          restaurants,
        ],
        alerts: [
          AssistedPaymentAlert(
            billId: 'bill-rent',
            payee: 'Aluguel',
            reason: 'Acima do limite por pagamento, sem confirmação no app',
            at: now.subtract(const Duration(hours: 3)),
          ),
          BudgetExceededAlert(
            budget: restaurants,
            at: now.subtract(const Duration(days: 1)),
          ),
        ],
      ),
    );
  }

  CompanySummary _company() {
    final today = _today;
    return CompanySummary(
      cash: _companyCash,
      sync: SyncInfo(
        accountCount: 2,
        syncedAt: _clock.now().subtract(const Duration(minutes: 6)),
      ),
      billed: const Money(1_984_000),
      invoiceCount: 3,
      dasEstimate: const Money(146_022),
      dasDue: today.addDays(43),
      inss: TaxEstimate(amount: const Money(93_231), due: today.addDays(11)),
      drafts: [
        for (final draft in _drafts())
          if (!_done.contains(draft.id))
            InvoiceDraft(
              id: draft.id,
              customer: draft.customer,
              amount: draft.amount,
              recurring: !_created.any((one) => one.id == draft.id),
              issueOn: draft.issueOn,
            ),
      ],
      unbilled: [
        if (!_done.contains('receipt-pix-lia'))
          UnbilledReceipt(
            id: 'receipt-pix-lia',
            payer: 'Lia Moreira',
            amount: const Money(120_000),
            receivedOn: today.addDays(-5),
          ),
      ],
    );
  }

  @override
  Future<Result<MonthlyClose>> monthlyClose() async {
    await _wait();
    return Ok(
      MonthlyClose(
        competence: YearMonth.of(_today).add(-1),
        cash: _companyCash,
        reserve: const Money(196_538),
        pending: const Money(45_000),
        revenueMissing: false,
        proLabore: const CloseStep(
          order: 1,
          kind: TransferKind.proLabore,
          amount: Money(470_500),
          recorded: Money(0),
          left: Money(470_500),
        ),
        distribution: const CloseStep(
          order: 2,
          kind: TransferKind.profitDistribution,
          amount: Money(3_905_962),
          recorded: Money(0),
          left: Money(3_905_962),
        ),
      ),
    );
  }

  @override
  Future<Result<FundingPlan>> funding() async {
    await _wait();
    return const Ok(
      FundingPlan(
        balance: Money(42_000),
        needed: Money(181_300),
        topUp: Money(139_300),
        lines: [
          FundingLine(
            name: '',
            amount: Money(30_000),
            on: CalendarDate(2026, 10, 8),
            kind: FundingLineKind.pix,
          ),
          FundingLine(
            name: 'Internet Rede',
            amount: Money(9_990),
            on: CalendarDate(2026, 10, 12),
            kind: FundingLineKind.bill,
          ),
          FundingLine(
            name: 'Condominio',
            amount: Money(55_000),
            on: CalendarDate(2026, 10, 15),
            kind: FundingLineKind.fixed,
          ),
          FundingLine(
            name: 'Plano de Saude',
            amount: Money(86_310),
            on: CalendarDate(2026, 11, 2),
            kind: FundingLineKind.expected,
          ),
        ],
        debit: FundingDebit(
          name: 'Banco Azul',
          balance: Money(150_000),
          total: Money(210_000),
          topUp: Money(60_000),
        ),
      ),
    );
  }

  @override
  Future<Result<CompanySummary>> company() async {
    await _wait();
    return Ok(_company());
  }

  @override
  Future<Result<ConsolidatedSummary>> consolidated() async {
    await _wait();
    final today = _today;
    return Ok(
      ConsolidatedSummary(
        personal: _personalBalance,
        company: _companyCash,
        externalIn: const Money(920_000),
        externalOut: const Money(-825_842),
        transfers: [
          InternalTransfer(
            id: 'transfer-distribution',
            kind: InternalTransferKind.profitDistribution,
            amount: const Money(500_000),
            on: today.addDays(-2),
          ),
          InternalTransfer(
            id: 'transfer-prolabore',
            kind: InternalTransferKind.proLabore,
            amount: const Money(780_000),
            on: today.addDays(-1),
          ),
        ],
      ),
    );
  }

  Future<Result<CompanySummary>> _settle(String id, List<String> open) async {
    await _wait();
    if (!open.contains(id)) return const Err(NotFoundFailure());
    _done.add(id);
    return Ok(_company());
  }

  // Mirrors the server: a foreign draft is issued only with its BRL total.
  @override
  Future<Result<CompanySummary>> approveDraft(String id) async {
    final draft = _drafts().where((draft) => draft.id == id).firstOrNull;
    if (draft != null && draft.amount.isForeign && draft.brlTotal == null) {
      await _wait();
      return const Err(
        ValidationFailure(
          'A foreign currency invoice needs its BRL total before issuing.',
        ),
      );
    }
    return await _settle(id, [for (final draft in _company().drafts) draft.id]);
  }

  @override
  Future<Result<CompanySummary>> issueInvoiceFor(String receiptId) =>
      _settle(receiptId, [for (final r in _company().unbilled) r.id]);

  List<InvoiceDraftDetail> _drafts() => [
    for (final draft in [
      InvoiceDraftDetail(
        id: 'draft-pomar',
        customer: 'Pomar Digital',
        description: 'Desenvolvimento de software',
        amount: const Money(800_000),
        issueOn: _today.addDays(2),
      ),
      InvoiceDraftDetail(
        id: 'draft-harbor',
        customer: 'Harbor Labs',
        description: 'Software development services',
        amount: const Money(239_900, currency: 'USD'),
        issueOn: _today.addDays(3),
      ),
      ..._created,
    ])
      _saved[draft.id] ?? draft,
  ];

  @override
  Future<Result<InvoiceDraftDetail>> invoiceDraft(String id) async {
    await _wait();
    final draft = _drafts().where((draft) => draft.id == id).firstOrNull;
    if (draft == null || _done.contains(id)) {
      return const Err(NotFoundFailure());
    }
    return Ok(draft);
  }

  @override
  Future<Result<CompanySummary>> updateDraft(
    String id,
    InvoiceDraftEdit edit,
  ) async {
    switch (await invoiceDraft(id)) {
      case Ok(:final value):
        _saved[id] = edit.applyTo(value);
        return Ok(_company());
      case Err(:final failure):
        return Err(failure);
    }
  }

  @override
  Future<Result<CompanySummary>> createDraft(NewInvoiceDraft draft) async {
    await _wait();
    final total = draft.brlTotal;
    _created.add(
      InvoiceDraftDetail(
        id: 'draft-new-${_created.length + 1}',
        customer: draft.customer,
        description: draft.description,
        amount: draft.amount,
        issueOn: draft.issueOn,
        brlTotal: draft.amount.isForeign && (total?.cents ?? 0) > 0
            ? total
            : null,
      ),
    );
    return Ok(_company());
  }

  @override
  Future<Result<List<InvoiceClientProfile>>> invoiceClients() async {
    await _wait();
    return const Ok([
      InvoiceClientProfile(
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
        amount: Money(239_900, currency: 'USD'),
      ),
      InvoiceClientProfile(
        customer: 'Pomar Digital',
        country: 'BR',
        description: 'Desenvolvimento de software',
        serviceCode: '1.07',
        amount: Money(800_000),
      ),
    ]);
  }
}
