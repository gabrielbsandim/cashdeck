import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/widgets/money/cd_amount.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:cashdeck/features/transactions/domain/transaction.dart';
import 'package:cashdeck/l10n/generated/app_localizations.dart';
import 'package:flutter/widgets.dart';
import 'package:intl/intl.dart';
import 'package:material_symbols_icons/symbols.dart';

typedef _Label = String Function(AppLocalizations l10n);

const Map<String, (_Label, IconData)> _builtIn = {
  'groceries': (_groceries, Symbols.shopping_cart_rounded),
  'restaurants': (_restaurants, Symbols.restaurant_rounded),
  'transport': (_transport, Symbols.directions_car_rounded),
  'fuel': (_fuel, Symbols.local_gas_station_rounded),
  'housing': (_housing, Symbols.home_rounded),
  'utilities': (_utilities, Symbols.bolt_rounded),
  'health': (_health, Symbols.medical_services_rounded),
  'education': (_education, Symbols.school_rounded),
  'leisure': (_leisure, Symbols.theater_comedy_rounded),
  'shopping': (_shopping, Symbols.shopping_bag_rounded),
  'subscriptions': (_subscriptions, Symbols.autorenew_rounded),
  'travel': (_travel, Symbols.flight_rounded),
  'taxes': (_taxes, Symbols.account_balance_rounded),
  'fees': (_fees, Symbols.receipt_rounded),
  'salary': (_salary, Symbols.badge_rounded),
  'income': (_income, Symbols.trending_up_rounded),
  'investments': (_investments, Symbols.savings_rounded),
  'transfers': (_transfers, Symbols.sync_alt_rounded),
  'services': (_services, Symbols.handyman_rounded),
  'other': (_other, Symbols.category_rounded),
};

String _groceries(AppLocalizations l10n) => l10n.categoryGroceries;
String _restaurants(AppLocalizations l10n) => l10n.categoryRestaurants;
String _transport(AppLocalizations l10n) => l10n.categoryTransport;
String _fuel(AppLocalizations l10n) => l10n.categoryFuel;
String _housing(AppLocalizations l10n) => l10n.categoryHousing;
String _utilities(AppLocalizations l10n) => l10n.categoryUtilities;
String _health(AppLocalizations l10n) => l10n.categoryHealth;
String _education(AppLocalizations l10n) => l10n.categoryEducation;
String _leisure(AppLocalizations l10n) => l10n.categoryLeisure;
String _shopping(AppLocalizations l10n) => l10n.categoryShopping;
String _subscriptions(AppLocalizations l10n) => l10n.categorySubscriptions;
String _travel(AppLocalizations l10n) => l10n.categoryTravel;
String _taxes(AppLocalizations l10n) => l10n.categoryTaxes;
String _fees(AppLocalizations l10n) => l10n.categoryFees;
String _salary(AppLocalizations l10n) => l10n.categorySalary;
String _income(AppLocalizations l10n) => l10n.categoryIncome;
String _investments(AppLocalizations l10n) => l10n.categoryInvestments;
String _transfers(AppLocalizations l10n) => l10n.categoryTransfers;
String _services(AppLocalizations l10n) => l10n.categoryServices;
String _other(AppLocalizations l10n) => l10n.categoryOther;

/// A built-in category in the app language; one the user made keeps its name.
String categoryName(AppLocalizations l10n, Category category) =>
    _builtIn[category.key]?.$1(l10n) ?? category.name;

IconData categoryIcon(Category? category) =>
    _builtIn[category?.key]?.$2 ?? Symbols.category_rounded;

/// The category of [transaction] among [categories], or null.
Category? categoryOf(Transaction transaction, List<Category> categories) {
  final id = transaction.categoryId;
  if (id == null) return null;
  return categories.where((category) => category.id == id).firstOrNull;
}

/// Empty while [categories] is still loading, so a known category never
/// flashes as removed.
String transactionCategoryLabel(
  AppLocalizations l10n,
  Transaction transaction,
  List<Category>? categories,
) {
  if (transaction.isUncategorized) return l10n.transactionUncategorized;
  if (categories == null) return '';
  final category = categoryOf(transaction, categories);
  if (category == null) return l10n.transactionCategoryUnknown;
  return categoryName(l10n, category);
}

/// Who chose the category, with the model's confidence when it did.
String? categorySourceLabel(AppLocalizations l10n, Transaction transaction) {
  final confidence = ((transaction.categoryConfidence ?? 0) * 100).round();
  return switch (transaction.categorizedBy) {
    null => null,
    CategorySource.user => l10n.categorySourceUser,
    CategorySource.rule => l10n.categorySourceRule,
    CategorySource.ai when transaction.categoryConfidence == null =>
      l10n.categorySourceAi,
    CategorySource.ai => l10n.categorySourceAiConfidence(confidence),
  };
}

CdAmountKind amountKindOf(Transaction transaction) =>
    switch (transaction.kind) {
      TransactionKind.income => CdAmountKind.income,
      TransactionKind.expense => CdAmountKind.expense,
      TransactionKind.transfer => CdAmountKind.transfer,
    };

/// Hoje, Ontem, or the weekday and date of [day].
String dayLabel(
  AppLocalizations l10n,
  CalendarDate day,
  CalendarDate today,
  String locale,
) {
  return switch (day.daysUntil(today)) {
    0 => l10n.relativeTodayTitle,
    1 => l10n.relativeYesterdayTitle,
    _ => DateFormat.MMMEd(
      locale,
    ).format(DateTime(day.year, day.month, day.day)),
  };
}

/// The days filter on its chip: one day or both ends, with the year only
/// when it is not the current one.
String daysLabel(
  AppLocalizations l10n, {
  required CalendarDate from,
  required CalendarDate to,
  required CalendarDate today,
  required String locale,
}) {
  String day(CalendarDate date) {
    final format = date.year == today.year
        ? DateFormat.MMMd(locale)
        : DateFormat.yMMMd(locale);
    return format.format(DateTime(date.year, date.month, date.day));
  }

  if (from == to) return day(from);
  return l10n.transactionsDaysRange(day(from), day(to));
}

/// The name with who holds the account, to tell apart two at the same bank.
String accountName(TransactionAccount account) =>
    withHolder(account.name, account.holder);

String withHolder(String name, String? holder) => switch (holder) {
  final String holder => '$name · $holder',
  null => name,
};

String? accountTypeLabel(AppLocalizations l10n, AccountType? type) =>
    switch (type) {
      AccountType.checking => l10n.accountTypeChecking,
      AccountType.savings => l10n.accountTypeSavings,
      AccountType.creditCard => l10n.accountTypeCreditCard,
      AccountType.investment => l10n.accountTypeInvestment,
      AccountType.wallet => l10n.accountTypeWallet,
      null => null,
    };

IconData accountTypeIcon(AccountType? type) => switch (type) {
  AccountType.creditCard => Symbols.credit_card_rounded,
  AccountType.savings || AccountType.investment => Symbols.savings_rounded,
  AccountType.wallet => Symbols.account_balance_wallet_rounded,
  AccountType.checking || null => Symbols.account_balance_rounded,
};

String transferKindLabel(AppLocalizations l10n, TransferKind kind) =>
    switch (kind) {
      TransferKind.profitDistribution => l10n.transferProfitDistribution,
      TransferKind.proLabore => l10n.transferProLabore,
      TransferKind.capitalContribution => l10n.transferCapitalContribution,
    };
