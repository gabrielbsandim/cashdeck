import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:equatable/equatable.dart';

/// The part of a draft invoice the editor shows, read from the server.
final class InvoiceDraftDetail extends Equatable {
  const new({
    required this.id,
    required this.customer,
    required this.description,
    required this.amount,
    required this.issueOn,
    this.brlTotal,
  });

  final String id;
  final String customer;
  final String description;
  final Money amount;
  final CalendarDate issueOn;

  /// The BRL received for a foreign currency amount; null until typed.
  final Money? brlTotal;

  @override
  List<Object?> get props => [
    id,
    customer,
    description,
    amount,
    issueOn,
    brlTotal,
  ];
}

enum InvoiceDraftProblem { customerMissing, descriptionMissing, amountMissing }

/// What the user changed in a draft; a null field stays as it was, except a
/// stored BRL total, which the server drops when the amount moves.
final class InvoiceDraftEdit extends Equatable {
  const new({
    this.customer,
    this.description,
    this.amount,
    this.issueOn,
    this.brlTotal,
  });

  /// The form values against [before], blank text trimmed first.
  factory between(
    InvoiceDraftDetail before, {
    required String customer,
    required String description,
    required Money amount,
    required CalendarDate issueOn,
    Money? brlTotal,
  }) {
    final name = customer.trim();
    final text = description.trim();
    return InvoiceDraftEdit(
      customer: name == before.customer ? null : name,
      description: text == before.description ? null : text,
      amount: amount == before.amount ? null : amount,
      issueOn: issueOn == before.issueOn ? null : issueOn,
      brlTotal: _brlTotalOf(before, amount, brlTotal),
    );
  }

  // The server drops the stored total when the amount moves, so a moved
  // amount resends it even when it reads the same.
  static Money? _brlTotalOf(
    InvoiceDraftDetail before,
    Money amount,
    Money? typed,
  ) {
    if (!before.amount.isForeign || typed == null || typed.cents <= 0) {
      return null;
    }
    if (amount != before.amount) return typed;
    return typed == before.brlTotal ? null : typed;
  }

  final String? customer;
  final String? description;
  final Money? amount;
  final CalendarDate? issueOn;
  final Money? brlTotal;

  bool get isEmpty =>
      customer == null &&
      description == null &&
      amount == null &&
      issueOn == null &&
      brlTotal == null;

  /// The first thing the server would refuse, checked before sending.
  InvoiceDraftProblem? get problem => switch (this) {
    InvoiceDraftEdit(customer: '') => InvoiceDraftProblem.customerMissing,
    InvoiceDraftEdit(description: '') => InvoiceDraftProblem.descriptionMissing,
    InvoiceDraftEdit(:final amount?) when amount.cents <= 0 =>
      InvoiceDraftProblem.amountMissing,
    _ => null,
  };

  /// [before] with the changes applied, as the server keeps it.
  InvoiceDraftDetail applyTo(InvoiceDraftDetail before) => InvoiceDraftDetail(
    id: before.id,
    customer: customer ?? before.customer,
    description: description ?? before.description,
    amount: amount ?? before.amount,
    issueOn: issueOn ?? before.issueOn,
    brlTotal: brlTotal ?? (amount == null ? before.brlTotal : null),
  );

  @override
  List<Object?> get props => [customer, description, amount, issueOn, brlTotal];
}
