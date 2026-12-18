import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:equatable/equatable.dart';

/// Where a foreign client without a tax id is, as the invoice prints it.
final class ClientAddress extends Equatable {
  const new({
    required this.street,
    required this.number,
    required this.district,
    required this.city,
    required this.state,
    required this.postalCode,
    this.complement,
  });

  /// The typed fields trimmed; null when every field is blank.
  static ClientAddress? typed({
    required String street,
    required String number,
    required String complement,
    required String district,
    required String city,
    required String state,
    required String postalCode,
  }) {
    final fields = [
      street,
      number,
      complement,
      district,
      city,
      state,
      postalCode,
    ].map((field) => field.trim()).toList();
    if (fields.every((field) => field.isEmpty)) return null;
    return ClientAddress(
      street: fields[0],
      number: fields[1],
      complement: fields[2].isEmpty ? null : fields[2],
      district: fields[3],
      city: fields[4],
      state: fields[5],
      postalCode: fields[6],
    );
  }

  final String street;
  final String number;
  final String? complement;
  final String district;
  final String city;
  final String state;
  final String postalCode;

  bool get isComplete => [
    street,
    number,
    district,
    city,
    state,
    postalCode,
  ].every((field) => field.isNotEmpty);

  @override
  List<Object?> get props => [
    street,
    number,
    complement,
    district,
    city,
    state,
    postalCode,
  ];
}

enum NewInvoiceProblem {
  customerMissing,
  countryInvalid,
  addressIncomplete,
  descriptionMissing,
  serviceCodeMissing,
  amountMissing,
  exportInBrl,
}

final _isoCountry = RegExp(r'^[A-Z]{2}$');

/// A one-off invoice draft as the user types it. A blank country or a null
/// address keeps what is stored for a known client.
final class NewInvoiceDraft extends Equatable {
  const new({
    required this.customer,
    required this.country,
    required this.description,
    required this.serviceCode,
    required this.amount,
    required this.competence,
    required this.issueOn,
    this.address,
    this.brlTotal,
    this.receiptId,
  });

  final String customer;
  final String country;
  final ClientAddress? address;
  final String description;
  final String serviceCode;
  final Money amount;
  final Money? brlTotal;
  final YearMonth competence;
  final CalendarDate issueOn;

  /// The money received that this invoice bills, when it starts from one.
  final String? receiptId;

  bool get isExport => country.isNotEmpty && country != 'BR';

  /// The first thing the server would refuse, checked before sending.
  NewInvoiceProblem? get problem {
    if (customer.isEmpty) return NewInvoiceProblem.customerMissing;
    if (country.isNotEmpty && !_isoCountry.hasMatch(country)) {
      return NewInvoiceProblem.countryInvalid;
    }
    if (isExport && address?.isComplete == false) {
      return NewInvoiceProblem.addressIncomplete;
    }
    if (description.isEmpty) return NewInvoiceProblem.descriptionMissing;
    if (serviceCode.isEmpty) return NewInvoiceProblem.serviceCodeMissing;
    if (amount.cents <= 0) return NewInvoiceProblem.amountMissing;
    if (isExport && !amount.isForeign) return NewInvoiceProblem.exportInBrl;
    return null;
  }

  @override
  List<Object?> get props => [
    customer,
    country,
    address,
    description,
    serviceCode,
    amount,
    brlTotal,
    competence,
    issueOn,
    receiptId,
  ];
}

/// A client already invoiced, with what its latest invoice carried, to start
/// a new one from.
final class InvoiceClientProfile extends Equatable {
  const new({
    required this.customer,
    required this.country,
    required this.description,
    required this.serviceCode,
    required this.amount,
    this.address,
  });

  final String customer;
  final String country;
  final ClientAddress? address;
  final String description;
  final String serviceCode;
  final Money amount;

  @override
  List<Object?> get props => [
    customer,
    country,
    address,
    description,
    serviceCode,
    amount,
  ];
}
