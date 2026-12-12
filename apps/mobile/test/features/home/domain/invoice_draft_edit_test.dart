import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  const before = InvoiceDraftDetail(
    id: 'draft',
    customer: 'Cliente Exemplo',
    description: 'Consultoria',
    amount: Money(5000),
    issueOn: CalendarDate(2026, 10, 10),
  );

  InvoiceDraftEdit editOf({
    String customer = 'Cliente Exemplo',
    String description = 'Consultoria',
    Money amount = const Money(5000),
    CalendarDate issueOn = const CalendarDate(2026, 10, 10),
  }) => InvoiceDraftEdit.between(
    before,
    customer: customer,
    description: description,
    amount: amount,
    issueOn: issueOn,
  );

  test('an untouched form is an empty edit', () {
    final edit = editOf(customer: ' Cliente Exemplo ');

    expect(edit.isEmpty, isTrue);
    expect(edit.problem, isNull);
    expect(edit.applyTo(before), before);
  });

  test('only the changed fields travel, trimmed', () {
    final edit = editOf(
      customer: ' Outro Cliente ',
      description: 'Suporte',
      amount: const Money(7000),
      issueOn: const CalendarDate(2026, 10, 15),
    );

    expect(
      edit,
      const InvoiceDraftEdit(
        customer: 'Outro Cliente',
        description: 'Suporte',
        amount: Money(7000),
        issueOn: CalendarDate(2026, 10, 15),
      ),
    );
    expect(edit.isEmpty, isFalse);
    expect(
      edit.applyTo(before),
      const InvoiceDraftDetail(
        id: 'draft',
        customer: 'Outro Cliente',
        description: 'Suporte',
        amount: Money(7000),
        issueOn: CalendarDate(2026, 10, 15),
      ),
    );
  });

  test('a blank name or text, or no amount, is caught before sending', () {
    expect(editOf(customer: '  ').problem, InvoiceDraftProblem.customerMissing);
    expect(
      editOf(description: '').problem,
      InvoiceDraftProblem.descriptionMissing,
    );
    expect(
      editOf(amount: const Money(0)).problem,
      InvoiceDraftProblem.amountMissing,
    );
    expect(editOf(amount: const Money(1)).problem, isNull);
  });

  group('the BRL total of a foreign draft', () {
    const usd = Money(239900, currency: 'USD');
    const stored = Money(1205815);
    const foreign = InvoiceDraftDetail(
      id: 'draft-usd',
      customer: 'Cliente Exemplo',
      description: 'Consultoria',
      amount: usd,
      issueOn: CalendarDate(2026, 10, 10),
      brlTotal: stored,
    );

    InvoiceDraftEdit foreignEdit({Money amount = usd, Money? brlTotal}) =>
        InvoiceDraftEdit.between(
          foreign,
          customer: 'Cliente Exemplo',
          description: 'Consultoria',
          amount: amount,
          issueOn: const CalendarDate(2026, 10, 10),
          brlTotal: brlTotal,
        );

    test('a BRL draft never carries a BRL total', () {
      final edit = InvoiceDraftEdit.between(
        before,
        customer: 'Cliente Exemplo',
        description: 'Consultoria',
        amount: const Money(7000),
        issueOn: const CalendarDate(2026, 10, 10),
        brlTotal: const Money(7000),
      );

      expect(edit.brlTotal, isNull);
      expect(edit.applyTo(before).brlTotal, isNull);
    });

    test('an unchanged amount sends only a typed total that differs', () {
      expect(
        foreignEdit(brlTotal: const Money(1300000)).brlTotal,
        const Money(1300000),
      );
      expect(foreignEdit(brlTotal: stored).brlTotal, isNull);
      expect(foreignEdit(brlTotal: stored).isEmpty, isTrue);
      expect(foreignEdit().brlTotal, isNull);
      expect(foreignEdit().isEmpty, isTrue);
    });

    test('a typed total alone is an edit', () {
      final edit = foreignEdit(brlTotal: const Money(1300000));

      expect(edit.isEmpty, isFalse);
      expect(edit.amount, isNull);
      expect(edit.problem, isNull);
    });

    test('a changed amount resends the total even when it is the same', () {
      const changed = Money(250000, currency: 'USD');

      expect(foreignEdit(amount: changed, brlTotal: stored).brlTotal, stored);
      expect(
        foreignEdit(
          amount: changed,
          brlTotal: const Money(1300000),
        ).brlTotal,
        const Money(1300000),
      );
      expect(foreignEdit(amount: changed).brlTotal, isNull);
    });

    test('a total with no cents counts as empty', () {
      const changed = Money(250000, currency: 'USD');

      expect(foreignEdit(brlTotal: const Money(0)).brlTotal, isNull);
      expect(foreignEdit(brlTotal: const Money(0)).isEmpty, isTrue);
      expect(foreignEdit(brlTotal: const Money(-5)).brlTotal, isNull);
      expect(
        foreignEdit(amount: changed, brlTotal: const Money(0)).brlTotal,
        isNull,
      );
    });

    test('applyTo keeps the stored total unless the amount moved', () {
      const changed = Money(250000, currency: 'USD');

      expect(
        foreignEdit(brlTotal: const Money(1300000)).applyTo(foreign).brlTotal,
        const Money(1300000),
      );
      expect(
        const InvoiceDraftEdit(customer: 'Outro').applyTo(foreign).brlTotal,
        stored,
      );
      expect(foreignEdit(amount: changed).applyTo(foreign).brlTotal, isNull);
      expect(
        foreignEdit(
          amount: changed,
          brlTotal: stored,
        ).applyTo(foreign).brlTotal,
        stored,
      );
    });

    test('the total takes part in equality', () {
      expect(
        const InvoiceDraftEdit(brlTotal: Money(1)),
        isNot(const InvoiceDraftEdit(brlTotal: Money(2))),
      );
      expect(
        foreign,
        isNot(
          const InvoiceDraftDetail(
            id: 'draft-usd',
            customer: 'Cliente Exemplo',
            description: 'Consultoria',
            amount: usd,
            issueOn: CalendarDate(2026, 10, 10),
          ),
        ),
      );
    });
  });
}
