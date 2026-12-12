import 'package:cashdeck/core/money/money.dart';
import 'package:cashdeck/core/time/calendar_date.dart';
import 'package:cashdeck/core/time/year_month.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:flutter_test/flutter_test.dart';

const _address = ClientAddress(
  street: 'Market Street',
  number: '100',
  district: 'Financial District',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
);

NewInvoiceDraft _draft({
  String customer = 'Harbor Labs',
  String country = 'US',
  ClientAddress? address = _address,
  String description = 'Software development services',
  String serviceCode = '1.07',
  Money amount = const Money(239900, currency: 'USD'),
}) => NewInvoiceDraft(
  customer: customer,
  country: country,
  address: address,
  description: description,
  serviceCode: serviceCode,
  amount: amount,
  competence: const YearMonth(2026, 10),
  issueOn: const CalendarDate(2026, 10, 12),
);

const _partial = ClientAddress(
  street: 'Market Street',
  number: '100',
  district: '',
  city: 'San Francisco',
  state: 'CA',
  postalCode: '94105',
);

void main() {
  group('NewInvoiceDraft.problem', () {
    test('a complete export has no problem', () {
      expect(_draft().problem, isNull);
    });

    test('a blank customer is the first problem', () {
      expect(_draft(customer: '').problem, NewInvoiceProblem.customerMissing);
    });

    test('a country that is not two uppercase letters is refused', () {
      for (final country in ['U', 'USA', 'us', 'U1', 'Us']) {
        expect(
          _draft(country: country).problem,
          NewInvoiceProblem.countryInvalid,
          reason: 'country "$country"',
        );
      }
    });

    test('an export without a typed address has no problem', () {
      expect(_draft(address: null).problem, isNull);
    });

    test('an export with a partial address is refused', () {
      expect(
        _draft(address: _partial).problem,
        NewInvoiceProblem.addressIncomplete,
      );
    });

    test('a blank description is refused', () {
      expect(
        _draft(description: '').problem,
        NewInvoiceProblem.descriptionMissing,
      );
    });

    test('a blank service code is refused', () {
      expect(
        _draft(serviceCode: '').problem,
        NewInvoiceProblem.serviceCodeMissing,
      );
    });

    test('a zero amount is refused, one cent is not', () {
      expect(
        _draft(amount: const Money(0, currency: 'USD')).problem,
        NewInvoiceProblem.amountMissing,
      );
      expect(_draft(amount: const Money(1, currency: 'USD')).problem, isNull);
    });

    test('the problems come in enum order', () {
      const zero = Money(0);
      expect(
        _draft(
          customer: '',
          country: 'us',
          address: null,
          description: '',
          serviceCode: '',
          amount: zero,
        ).problem,
        NewInvoiceProblem.customerMissing,
      );
      expect(
        _draft(
          country: 'us',
          address: null,
          description: '',
          serviceCode: '',
          amount: zero,
        ).problem,
        NewInvoiceProblem.countryInvalid,
      );
      expect(
        _draft(
          address: _partial,
          description: '',
          serviceCode: '',
          amount: zero,
        ).problem,
        NewInvoiceProblem.addressIncomplete,
      );
      expect(
        _draft(description: '', serviceCode: '', amount: zero).problem,
        NewInvoiceProblem.descriptionMissing,
      );
      expect(
        _draft(serviceCode: '', amount: zero).problem,
        NewInvoiceProblem.serviceCodeMissing,
      );
      expect(_draft(amount: zero).problem, NewInvoiceProblem.amountMissing);
    });

    test('a BR draft with a partial or no address has no problem', () {
      expect(
        _draft(
          country: 'BR',
          address: null,
          amount: const Money(50000),
        ).problem,
        isNull,
      );
      expect(
        _draft(
          country: 'BR',
          address: const ClientAddress(
            street: 'Rua Exemplo',
            number: '',
            district: '',
            city: '',
            state: '',
            postalCode: '',
          ),
          amount: const Money(50000),
        ).problem,
        isNull,
      );
    });

    test('isExport is true for any country but BR or a blank one', () {
      expect(_draft().isExport, isTrue);
      expect(_draft(country: 'BR').isExport, isFalse);
      expect(_draft(country: '').isExport, isFalse);
    });

    test('a blank country keeps the stored one and is no problem', () {
      expect(_draft(country: '', address: null).problem, isNull);
    });
  });

  group('ClientAddress', () {
    test('typed is null when every field is blank', () {
      expect(
        ClientAddress.typed(
          street: '',
          number: ' ',
          complement: '',
          district: '  ',
          city: '',
          state: '',
          postalCode: '',
        ),
        isNull,
      );
    });

    test('typed trims every field and reads a blank complement as null', () {
      expect(
        ClientAddress.typed(
          street: ' Market Street ',
          number: ' 100',
          complement: '   ',
          district: 'Financial District ',
          city: ' San Francisco ',
          state: ' CA',
          postalCode: ' 94105 ',
        ),
        _address,
      );
    });

    test('typed keeps a trimmed complement', () {
      final address = ClientAddress.typed(
        street: 'Market Street',
        number: '100',
        complement: ' Suite 4 ',
        district: 'Financial District',
        city: 'San Francisco',
        state: 'CA',
        postalCode: '94105',
      );

      expect(address?.complement, 'Suite 4');
    });

    test('typed keeps a partial address, which is not complete', () {
      final address = ClientAddress.typed(
        street: 'Market Street',
        number: '',
        complement: '',
        district: '',
        city: '',
        state: '',
        postalCode: '',
      );

      expect(address, isNotNull);
      expect(address!.isComplete, isFalse);
    });

    test('isComplete needs every field but the complement', () {
      expect(_address.isComplete, isTrue);
      expect(
        const ClientAddress(
          street: 'Market Street',
          number: '100',
          complement: 'Suite 4',
          district: 'Financial District',
          city: 'San Francisco',
          state: 'CA',
          postalCode: '94105',
        ).isComplete,
        isTrue,
      );
      expect(
        const ClientAddress(
          street: 'Market Street',
          number: '100',
          district: 'Financial District',
          city: 'San Francisco',
          state: 'CA',
          postalCode: '',
        ).isComplete,
        isFalse,
      );
    });
  });
}
