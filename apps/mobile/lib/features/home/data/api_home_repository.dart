import 'package:cashdeck/core/network/guard_request.dart';
import 'package:cashdeck/core/network/json_reader.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/features/home/data/home_dtos.dart';
import 'package:cashdeck/features/home/domain/home_repository.dart';
import 'package:cashdeck/features/home/domain/home_summary.dart';
import 'package:cashdeck/features/home/domain/invoice_draft_edit.dart';
import 'package:cashdeck/features/home/domain/monthly_close.dart';
import 'package:cashdeck/features/home/domain/new_invoice_draft.dart';
import 'package:dio/dio.dart';

final class ApiHomeRepository implements HomeRepository {
  const new(this._dio);

  final Dio _dio;

  static const path = '/api/v1/home';

  static const invoicesPath = '/api/v1/invoices';

  Future<JsonMap> _get(String section) async {
    final response = await _dio.get<Object?>('$path/$section');
    return asJsonMap(unwrapData(response.data));
  }

  Future<JsonMap> _post(String action) async {
    final response = await _dio.post<Object?>(
      '$path/company/$action',
      data: const <String, Object?>{},
    );
    return asJsonMap(unwrapData(response.data));
  }

  @override
  Future<Result<PersonalSummary>> personal() =>
      guardRequest(() async => personalFromJson(await _get('personal')));

  @override
  Future<Result<FundingPlan>> funding() =>
      guardRequest(() async => fundingFromJson(await _get('personal/funding')));

  @override
  Future<Result<CompanySummary>> company() =>
      guardRequest(() async => companyFromJson(await _get('company')));

  @override
  Future<Result<MonthlyClose>> monthlyClose() => guardRequest(
    () async => monthlyCloseFromJson(await _get('company/close')),
  );

  @override
  Future<Result<ConsolidatedSummary>> consolidated() => guardRequest(
    () async => consolidatedFromJson(await _get('consolidated')),
  );

  @override
  Future<Result<CompanySummary>> approveDraft(String id) => guardRequest(
    () async => companyFromJson(
      await _post('drafts/${Uri.encodeComponent(id)}/approve'),
    ),
  );

  @override
  Future<Result<CompanySummary>> issueInvoiceFor(String receiptId) =>
      guardRequest(
        () async => companyFromJson(
          await _post('unbilled/${Uri.encodeComponent(receiptId)}/invoice'),
        ),
      );

  @override
  Future<Result<InvoiceDraftDetail>> invoiceDraft(String id) =>
      guardRequest(() async {
        final response = await _dio.get<Object?>(
          '$invoicesPath/${Uri.encodeComponent(id)}',
        );
        return invoiceDraftFromJson(asJsonMap(unwrapData(response.data)));
      });

  @override
  Future<Result<CompanySummary>> updateDraft(
    String id,
    InvoiceDraftEdit edit,
  ) => guardRequest(() async {
    await _dio.patch<Object?>(
      '$invoicesPath/${Uri.encodeComponent(id)}',
      data: invoiceDraftEditToJson(edit),
    );
    return companyFromJson(await _get('company'));
  });

  @override
  Future<Result<CompanySummary>> createDraft(NewInvoiceDraft draft) =>
      guardRequest(() async {
        await _dio.post<Object?>(
          invoicesPath,
          data: newInvoiceDraftToJson(draft),
        );
        return companyFromJson(await _get('company'));
      });

  @override
  Future<Result<List<InvoiceClientProfile>>> invoiceClients() =>
      guardRequest(() async {
        final response = await _dio.get<Object?>('$invoicesPath/clients');
        return [
          for (final json in asJsonMapList(unwrapData(response.data)))
            invoiceClientProfileFromJson(json),
        ];
      });
}
