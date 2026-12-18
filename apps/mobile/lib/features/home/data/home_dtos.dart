import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/network/json_reader.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:cashdeck/features/transactions/data/api_transfers_repository.dart';

const Map<String, BudgetCategory> _categories = {
  'transport': BudgetCategory.transport,
  'groceries': BudgetCategory.groceries,
  'restaurants': BudgetCategory.restaurants,
};

const Map<String, InternalTransferKind> _transferKinds = {
  'PROFIT_DISTRIBUTION': InternalTransferKind.profitDistribution,
  'PRO_LABORE': InternalTransferKind.proLabore,
  'CAPITAL_CONTRIBUTION': InternalTransferKind.capitalContribution,
};

const Map<String, FundingLineKind> _fundingLineKinds = {
  'BILL': FundingLineKind.bill,
  'EXPECTED': FundingLineKind.expected,
  'FIXED': FundingLineKind.fixed,
  'PIX': FundingLineKind.pix,
};

SyncInfo syncFromJson(JsonMap json) => SyncInfo(
  accountCount: readInt(json, 'accountCount'),
  syncedAt: readOptionalDateTime(json, 'syncedAt'),
);

ReserveSummary? reserveFromJson(JsonMap? json) {
  if (json == null) return null;
  return ReserveSummary(
    institution: readString(json, 'institution'),
    product: readString(json, 'product'),
    balance: readMoney(json, 'balance'),
    monthYield: readMoney(json, 'monthYield'),
    coverDays: readInt(json, 'coverDays'),
    cdiPercent: readOptionalInt(json, 'cdiPercent'),
  );
}

BudgetSummary budgetFromJson(JsonMap json) {
  final name = readString(json, 'category');
  return BudgetSummary(
    category: _categories[name] ?? BudgetCategory.other,
    name: name,
    spent: readMoney(json, 'spent'),
    limit: readMoney(json, 'limit'),
  );
}

/// An alert type the app does not know yet is skipped, not an error, so a
/// newer server never blanks Início.
HomeAlert? alertFromJson(JsonMap json) => switch (json['type']) {
  'ASSISTED_PAYMENT' => AssistedPaymentAlert(
    billId: readString(json, 'billId'),
    payee: readString(json, 'payee'),
    reason: readString(json, 'reason'),
    at: readDateTime(json, 'at'),
  ),
  'BUDGET_EXCEEDED' => BudgetExceededAlert(
    budget: budgetFromJson(readMap(json, 'budget')),
    at: readDateTime(json, 'at'),
  ),
  _ => null,
};

CashForecast forecastFromJson(JsonMap json) => CashForecast(
  from: readDate(json, 'from'),
  balances: readMapList(json, 'balances').map(moneyFromJson).toList(),
  floor: readMoney(json, 'floor'),
);

PersonalSummary personalFromJson(JsonMap json) => PersonalSummary(
  balance: readMoney(json, 'balance'),
  sync: syncFromJson(readMap(json, 'sync')),
  reserve: reserveFromJson(readOptionalMap(json, 'reserve')),
  forecast: forecastFromJson(readMap(json, 'forecast')),
  budgets: readMapList(json, 'budgets').map(budgetFromJson).toList(),
  alerts: readMapList(json, 'alerts').map(alertFromJson).nonNulls.toList(),
);

CompanySummary companyFromJson(JsonMap json) => CompanySummary(
  cash: readMoney(json, 'cash'),
  sync: syncFromJson(readMap(json, 'sync')),
  billed: readMoney(json, 'billed'),
  invoiceCount: readInt(json, 'invoiceCount'),
  dasEstimate: readMoney(json, 'dasEstimate'),
  dasDue: readDate(json, 'dasDue'),
  inss: taxEstimateFromJson(readOptionalMap(json, 'inss')),
  drafts: [
    for (final draft in readMapList(json, 'drafts'))
      InvoiceDraft(
        id: readString(draft, 'id'),
        customer: readString(draft, 'customer'),
        amount: readMoney(draft, 'amount'),
        recurring: readBool(draft, 'recurring'),
        issueOn: readDate(draft, 'issueOn'),
      ),
  ],
  unbilled: [
    for (final receipt in readMapList(json, 'unbilled'))
      UnbilledReceipt(
        id: readString(receipt, 'id'),
        payer: readString(receipt, 'payer'),
        amount: readMoney(receipt, 'amount'),
        receivedOn: readDate(receipt, 'receivedOn'),
      ),
  ],
);

ConsolidatedSummary consolidatedFromJson(JsonMap json) => ConsolidatedSummary(
  personal: readMoney(json, 'personal'),
  company: readMoney(json, 'company'),
  externalIn: readMoney(json, 'externalIn'),
  externalOut: readMoney(json, 'externalOut'),
  // A transfer kind the app does not know yet is skipped, like alerts, so a
  // newer server never blanks Início.
  transfers: [
    for (final transfer in readMapList(json, 'transfers'))
      if (_transferKinds[transfer['kind']] case final kind?)
        InternalTransfer(
          id: readString(transfer, 'id'),
          kind: kind,
          amount: readMoney(transfer, 'amount'),
          on: readDate(transfer, 'on'),
        ),
  ],
);

TaxEstimate? taxEstimateFromJson(JsonMap? json) {
  if (json == null) return null;
  return TaxEstimate(
    amount: readMoney(json, 'estimate'),
    due: readDate(json, 'due'),
  );
}

FundingPlan fundingFromJson(JsonMap json) {
  final balance = readOptionalMap(json, 'balance');
  final debit = readOptionalMap(json, 'debit');
  return FundingPlan(
    balance: balance == null ? null : moneyFromJson(balance),
    needed: readMoney(json, 'needed'),
    topUp: readMoney(json, 'topUp'),
    lines: [
      for (final line in readMapList(json, 'lines'))
        FundingLine(
          name: readString(line, 'name'),
          amount: readMoney(line, 'amount'),
          on: readDate(line, 'on'),
          kind: readEnum(line, 'kind', _fundingLineKinds),
        ),
    ],
    debit: debit == null
        ? null
        : FundingDebit(
            name: readString(debit, 'name'),
            balance: readMoney(debit, 'balance'),
            total: readMoney(debit, 'total'),
            topUp: readMoney(debit, 'topUp'),
          ),
  );
}

InvoiceDraftDetail invoiceDraftFromJson(JsonMap json) => InvoiceDraftDetail(
  id: readString(json, 'id'),
  customer: readString(json, 'client'),
  description: readString(json, 'description'),
  amount: readMoney(json, 'amount'),
  issueOn: readDate(json, 'issueOn'),
  brlTotal: switch (readOptionalInt(json, 'brlAmountCents')) {
    final int cents => Money(cents),
    null => null,
  },
);

/// Only what changed travels; a new customer name is matched to a client by
/// the server.
Map<String, Object?> invoiceDraftEditToJson(InvoiceDraftEdit edit) => {
  if (edit.customer case final name?) 'client': {'name': name},
  'description': ?edit.description,
  if (edit.amount case final amount?) 'amountCents': amount.cents,
  if (edit.issueOn case final day?) 'issueOn': day.iso,
  if (edit.brlTotal case final total?) 'brlAmountCents': total.cents,
};

// A sent country replaces the stored one, so a blank country is left out; a
// BRL invoice refuses a BRL total.
JsonMap newInvoiceDraftToJson(NewInvoiceDraft draft) => {
  'client': {
    'name': draft.customer,
    if (draft.country.isNotEmpty) 'country': draft.country,
    if (draft.address case final address? when draft.isExport)
      'address': {
        'street': address.street,
        'number': address.number,
        'complement': ?address.complement,
        'district': address.district,
        'city': address.city,
        'state': address.state,
        'postalCode': address.postalCode,
      },
  },
  'description': draft.description,
  'serviceCode': draft.serviceCode,
  'amountCents': draft.amount.cents,
  'currency': draft.amount.currency,
  if (draft.brlTotal case final total?
      when draft.amount.isForeign && total.cents > 0)
    'brlAmountCents': total.cents,
  'competence': draft.competence.iso,
  'issueOn': draft.issueOn.iso,
  'receiptId': ?draft.receiptId,
};

ClientAddress clientAddressFromJson(JsonMap json) => ClientAddress(
  street: readString(json, 'street'),
  number: readString(json, 'number'),
  complement: readOptionalString(json, 'complement'),
  district: readString(json, 'district'),
  city: readString(json, 'city'),
  state: readString(json, 'state'),
  postalCode: readString(json, 'postalCode'),
);

InvoiceClientProfile invoiceClientProfileFromJson(JsonMap json) {
  final client = readMap(json, 'client');
  return InvoiceClientProfile(
    customer: readString(client, 'name'),
    country: readString(client, 'country'),
    address: switch (readOptionalMap(client, 'address')) {
      final JsonMap address => clientAddressFromJson(address),
      null => null,
    },
    description: readString(json, 'description'),
    serviceCode: readString(json, 'serviceCode'),
    amount: Money(
      readInt(json, 'amountCents'),
      currency: readString(json, 'currency'),
    ),
  );
}

Money? _optionalMoney(JsonMap json, String key) {
  final value = readOptionalMap(json, key);
  return value == null ? null : moneyFromJson(value);
}

CloseStep _closeStepFromJson(JsonMap json) => CloseStep(
  order: readInt(json, 'order'),
  kind: readEnum(json, 'kind', transferKinds),
  amount: _optionalMoney(json, 'amount'),
  recorded: readMoney(json, 'recorded'),
  left: _optionalMoney(json, 'left'),
);

MonthlyClose monthlyCloseFromJson(JsonMap json) {
  final steps = readMapList(json, 'steps').map(_closeStepFromJson).toList()
    ..sort((a, b) => a.order.compareTo(b.order));
  return MonthlyClose(
    competence: YearMonth.parse(readString(json, 'competence')),
    cash: readMoney(json, 'cash'),
    reserve: readMoney(json, 'reserve'),
    pending: readMoney(json, 'pending'),
    revenueMissing: readBool(json, 'revenueMissing'),
    proLabore: steps.first,
    distribution: steps.last,
  );
}
