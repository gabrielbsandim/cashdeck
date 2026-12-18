import 'package:cashdeck/core/di/core_providers.dart';
import 'package:cashdeck/core/error/failure_message.dart';
import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/core/theme/app_money_colors.dart';
import 'package:cashdeck/core/theme/app_spacing.dart';
import 'package:cashdeck/core/theme/app_text_styles.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/core/widgets/buttons/cd_button.dart';
import 'package:cashdeck/core/widgets/inputs/cd_currency_input.dart';
import 'package:cashdeck/core/widgets/inputs/cd_filter_chip.dart';
import 'package:cashdeck/core/widgets/inputs/cd_segmented.dart';
import 'package:cashdeck/core/widgets/inputs/cd_text_field.dart';
import 'package:cashdeck/core/widgets/states/cd_skeleton.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:cashdeck/features/home/home_providers.dart';
import 'package:cashdeck/features/home/presentation/home_controller.dart';
import 'package:cashdeck/features/invoices/invoices_providers.dart';
import 'package:cashdeck/l10n/generated/app_localizations.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_symbols_icons/symbols.dart';

String newInvoiceProblemMessage(
  AppLocalizations l10n,
  NewInvoiceProblem problem,
) => switch (problem) {
  NewInvoiceProblem.customerMissing => l10n.draftCustomerMissing,
  NewInvoiceProblem.countryInvalid => l10n.newInvoiceCountryInvalid,
  NewInvoiceProblem.addressIncomplete => l10n.newInvoiceAddressIncomplete,
  NewInvoiceProblem.descriptionMissing => l10n.draftDescriptionMissing,
  NewInvoiceProblem.serviceCodeMissing => l10n.newInvoiceServiceCodeMissing,
  NewInvoiceProblem.amountMissing => l10n.draftAmountMissing,
  NewInvoiceProblem.exportInBrl => l10n.newInvoiceExportCurrency,
};

/// The issuer's service code; Sefin reads it as the prefix of the issuer's
/// national code, so a one-off note starts from it.
final FutureProvider<String> issuerServiceCodeProvider =
    FutureProvider.autoDispose<String>((ref) async {
      final result = await ref.watch(issuerRepositoryProvider).setup();
      return switch (result) {
        Ok(:final value) => value.serviceCode.code,
        Err() => '',
      };
    });

/// Without them the form is typed from scratch, so a failed read shows none.
final FutureProvider<List<InvoiceClientProfile>> invoiceClientsProvider =
    FutureProvider.autoDispose<List<InvoiceClientProfile>>((ref) async {
      final result = await ref.watch(homeRepositoryProvider).invoiceClients();
      return switch (result) {
        Ok(:final value) => value,
        Err() => const [],
      };
    });

const _currencies = ['BRL', 'USD', 'EUR'];

const _addressFields = [
  'street',
  'number',
  'complement',
  'district',
  'city',
  'state',
  'postalCode',
];

String _addressLabel(AppLocalizations l10n, String field) => switch (field) {
  'street' => l10n.newInvoiceStreet,
  'number' => l10n.newInvoiceNumber,
  'complement' => l10n.newInvoiceComplement,
  'district' => l10n.newInvoiceDistrict,
  'city' => l10n.newInvoiceCity,
  'state' => l10n.newInvoiceState,
  _ => l10n.newInvoicePostalCode,
};

/// A one-off invoice draft for the company, blank or billing a receipt; pops
/// true once created.
class NewInvoiceForm extends ConsumerWidget {
  const new({this.receipt, super.key});

  final UnbilledReceipt? receipt;

  static Key profileKey(String customer) =>
      Key('new-invoice-profile-$customer');
  static const customerKey = Key('new-invoice-customer');
  static const countryKey = Key('new-invoice-country');
  static Key addressKey(String field) => Key('new-invoice-address-$field');
  static const descriptionKey = Key('new-invoice-description');
  static const serviceCodeKey = Key('new-invoice-service-code');
  static const currencyKey = Key('new-invoice-currency');
  static const amountKey = Key('new-invoice-amount');
  static const brlTotalKey = Key('new-invoice-brl-total');
  static const competenceKey = Key('new-invoice-competence');
  static const issueOnKey = Key('new-invoice-issue-on');
  static const saveKey = Key('new-invoice-save');
  static const errorKey = Key('new-invoice-error');

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return switch (ref.watch(issuerServiceCodeProvider)) {
      AsyncData(:final value) => _NewInvoiceBody(
        serviceCode: value,
        receipt: receipt,
      ),
      AsyncError() => _NewInvoiceBody(serviceCode: '', receipt: receipt),
      _ => const SizedBox(height: 240, child: CdLoading()),
    };
  }
}

class _NewInvoiceBody extends ConsumerStatefulWidget {
  const new({required this.serviceCode, required this.receipt});

  final String serviceCode;
  final UnbilledReceipt? receipt;

  @override
  ConsumerState<_NewInvoiceBody> createState() => _NewInvoiceBodyState();
}

class _NewInvoiceBodyState extends ConsumerState<_NewInvoiceBody> {
  final _customer = TextEditingController();
  final _country = TextEditingController();
  final Map<String, TextEditingController> _address = {
    for (final field in _addressFields) field: TextEditingController(),
  };
  final _description = TextEditingController();
  late final _serviceCode = TextEditingController(text: widget.serviceCode);
  late final CalendarDate _today = CalendarDate.brazilToday(
    ref.read(clockProvider).now(),
  );
  late YearMonth _competence = YearMonth.of(
    widget.receipt?.receivedOn ?? _today,
  );
  late CalendarDate _issueOn = _today;
  String _currency = Money.brl;
  late int _amountCents = _received?.cents ?? 0;
  var _amountField = 0;
  InvoiceClientProfile? _profile;
  Money? _brlTotal;
  var _brlField = 0;
  var _saving = false;
  String? _error;

  @override
  void dispose() {
    for (final controller in [
      _customer,
      _country,
      ..._address.values,
      _description,
      _serviceCode,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  String get _countryCode => _country.text.trim().toUpperCase();

  bool get _isExport => _countryCode.isNotEmpty && _countryCode != 'BR';

  bool get _isForeign => _currency != Money.brl;

  // Only BRL money can fill the form: it is the BRL amount or the BRL total.
  Money? get _received => switch (widget.receipt?.amount) {
    final Money amount when !amount.isForeign => amount,
    _ => null,
  };

  NewInvoiceDraft get _draft => NewInvoiceDraft(
    customer: _customer.text.trim(),
    country: _countryCode,
    address: _isExport ? _typedAddress : null,
    description: _description.text.trim(),
    serviceCode: _serviceCode.text.trim(),
    amount: Money(_amountCents, currency: _currency),
    brlTotal: _isForeign ? _brlTotal : null,
    competence: _competence,
    issueOn: _issueOn,
    receiptId: widget.receipt?.id,
  );

  ClientAddress? get _typedAddress => ClientAddress.typed(
    street: _address['street']!.text,
    number: _address['number']!.text,
    complement: _address['complement']!.text,
    district: _address['district']!.text,
    city: _address['city']!.text,
    state: _address['state']!.text,
    postalCode: _address['postalCode']!.text,
  );

  // The BRL total belongs to one foreign amount; leaving for BRL drops it and
  // a new key rebuilds the field empty.
  void _changeCurrency(String currency) {
    final wasForeign = _isForeign;
    setState(() {
      _currency = currency;
      if (_received != null && wasForeign != _isForeign) {
        _fillAmounts(foreignCents: 0);
        return;
      }
      if (_isForeign) return;
      _brlTotal = null;
      _brlField++;
    });
  }

  // A foreign invoice keeps its own amount; the BRL comes from the receipt or
  // is typed, never from a past invoice.
  void _fillAmounts({required int foreignCents}) {
    _amountCents = _isForeign ? foreignCents : _received?.cents ?? 0;
    _amountField++;
    _brlTotal = _isForeign ? _received : null;
    _brlField++;
  }

  // The dates stay those of this note.
  void _applyProfile(InvoiceClientProfile profile) {
    final address = profile.address;
    final typed = {
      'street': ?address?.street,
      'number': ?address?.number,
      'complement': ?address?.complement,
      'district': ?address?.district,
      'city': ?address?.city,
      'state': ?address?.state,
      'postalCode': ?address?.postalCode,
    };
    setState(() {
      _profile = profile;
      _customer.text = profile.customer;
      _country.text = profile.country;
      for (final field in _addressFields) {
        _address[field]!.text = typed[field] ?? '';
      }
      _description.text = profile.description;
      _serviceCode.text = profile.serviceCode;
      _currency = profile.amount.currency;
      _fillAmounts(foreignCents: profile.amount.cents);
    });
  }

  DateTime _dateOf(CalendarDate day) => DateTime(day.year, day.month, day.day);

  Future<CalendarDate?> _pick(CalendarDate initial) async {
    final picked = await showDatePicker(
      context: context,
      initialDate: _dateOf(initial),
      firstDate: DateTime(_today.year - 1),
      lastDate: DateTime(_today.year + 1, 12, 31),
    );
    return picked == null ? null : CalendarDate.fromDateTime(picked);
  }

  Future<void> _pickCompetence() async {
    final picked = await _pick(_competence.firstDay);
    if (picked == null) return;
    setState(() => _competence = YearMonth.of(picked));
  }

  Future<void> _pickIssueOn() async {
    final picked = await _pick(_issueOn);
    if (picked == null) return;
    setState(() => _issueOn = picked);
  }

  Future<void> _save() async {
    final l10n = AppLocalizations.of(context);
    final draft = _draft;
    final problem = draft.problem;
    setState(
      () => _error = problem == null
          ? null
          : newInvoiceProblemMessage(l10n, problem),
    );
    if (problem != null) return;
    setState(() => _saving = true);
    final navigator = Navigator.of(context);
    final failure = await ref
        .read(homeControllerProvider.notifier)
        .createDraft(draft);
    if (!mounted) return;
    if (failure == null) {
      navigator.pop(true);
      return;
    }
    setState(() {
      _saving = false;
      _error = failure.userMessage(l10n);
    });
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final error = _error;
    const gap = SizedBox(height: AppSpacing.md);
    final competence =
        '${_competence.month.toString().padLeft(2, '0')}/${_competence.year}';
    final profiles = ref.watch(invoiceClientsProvider).value ?? const [];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (profiles.isNotEmpty) ...[
          Text(l10n.newInvoiceProfiles, style: AppTextStyles.labelMd),
          Wrap(
            spacing: AppSpacing.sm,
            children: [
              for (final profile in profiles)
                CdFilterChip(
                  key: NewInvoiceForm.profileKey(profile.customer),
                  label: profile.customer,
                  selected: profile == _profile,
                  onTap: () => _applyProfile(profile),
                ),
            ],
          ),
          gap,
        ],
        CdTextField(
          key: NewInvoiceForm.customerKey,
          controller: _customer,
          label: l10n.draftCustomer,
          textInputAction: TextInputAction.next,
        ),
        gap,
        CdTextField(
          key: NewInvoiceForm.countryKey,
          controller: _country,
          label: l10n.newInvoiceCountry,
          helperText: l10n.newInvoiceCountryHint,
          onChanged: (_) => setState(() {}),
        ),
        if (_isExport) ...[
          for (final field in _addressFields) ...[
            gap,
            CdTextField(
              key: NewInvoiceForm.addressKey(field),
              controller: _address[field],
              label: _addressLabel(l10n, field),
              helperText: field == 'street' ? l10n.newInvoiceAddressHint : null,
              textInputAction: TextInputAction.next,
            ),
          ],
        ],
        gap,
        CdTextField(
          key: NewInvoiceForm.descriptionKey,
          controller: _description,
          label: l10n.draftDescription,
          maxLines: 3,
        ),
        gap,
        CdTextField(
          key: NewInvoiceForm.serviceCodeKey,
          controller: _serviceCode,
          label: l10n.newInvoiceServiceCode,
        ),
        gap,
        CdSegmented<String>(
          key: NewInvoiceForm.currencyKey,
          segments: [for (final code in _currencies) CdSegment(code, code)],
          selected: _currency,
          onChanged: _changeCurrency,
        ),
        gap,
        KeyedSubtree(
          key: ValueKey('amount-$_amountField'),
          child: CdCurrencyInput(
            key: NewInvoiceForm.amountKey,
            label: l10n.draftAmount,
            large: false,
            initial: Money(_amountCents, currency: _currency),
            onChanged: (value) => setState(() => _amountCents = value.cents),
          ),
        ),
        if (_isForeign) ...[
          gap,
          KeyedSubtree(
            key: ValueKey(_brlField),
            child: CdCurrencyInput(
              key: NewInvoiceForm.brlTotalKey,
              label: l10n.draftBrlTotal,
              large: false,
              initial: _brlTotal ?? const Money(0),
              onChanged: (value) => setState(() => _brlTotal = value),
            ),
          ),
        ],
        gap,
        CdButton.outlined(
          key: NewInvoiceForm.competenceKey,
          icon: Symbols.calendar_month_rounded,
          label: l10n.newInvoiceCompetence(competence),
          onPressed: _pickCompetence,
        ),
        gap,
        CdButton.outlined(
          key: NewInvoiceForm.issueOnKey,
          icon: Symbols.event_rounded,
          label: l10n.draftIssueOn(_issueOn.display),
          onPressed: _pickIssueOn,
        ),
        if (error != null) ...[
          gap,
          Text(
            error,
            key: NewInvoiceForm.errorKey,
            style: AppTextStyles.bodyMd.copyWith(color: context.money.failed),
          ),
        ],
        const SizedBox(height: AppSpacing.xl),
        CdButton.filled(
          key: NewInvoiceForm.saveKey,
          expand: true,
          label: l10n.draftSave,
          loading: _saving,
          onPressed: _save,
        ),
      ],
    );
  }
}
