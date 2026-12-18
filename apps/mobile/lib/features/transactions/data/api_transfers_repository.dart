import 'package:cashdeck/core/files/local_file.dart';
import 'package:cashdeck/core/network/file_transfer.dart';
import 'package:cashdeck/core/network/guard_request.dart';
import 'package:cashdeck/core/network/json_reader.dart';
import 'package:cashdeck/core/result/result.dart';
import 'package:cashdeck/features/entities/data/entity_dtos.dart';
import 'package:cashdeck/features/transactions/domain/internal_transfer.dart';
import 'package:dio/dio.dart';

const Map<String, TransferKind> transferKinds = {
  'PROFIT_DISTRIBUTION': TransferKind.profitDistribution,
  'PRO_LABORE': TransferKind.proLabore,
  'CAPITAL_CONTRIBUTION': TransferKind.capitalContribution,
};

String transferKindName(TransferKind kind) =>
    transferKinds.entries.firstWhere((entry) => entry.value == kind).key;

TransferParty _party(JsonMap json) => TransferParty(
  owner: readEntityKind(json, 'owner'),
  holder: readString(json, 'holder'),
  account: readString(json, 'account'),
);

TransferDetail transferFromJson(JsonMap json) => TransferDetail(
  id: readString(json, 'id'),
  kind: readEnum(json, 'kind', transferKinds),
  amount: readMoney(json, 'amount'),
  at: readDateTime(json, 'at'),
  rail: readString(json, 'rail'),
  from: _party(readMap(json, 'from')),
  to: _party(readMap(json, 'to')),
  document: readOptionalString(json, 'document'),
);

final class ApiTransfersRepository implements TransfersRepository {
  const new(this._dio);

  final Dio _dio;

  static const path = '/api/v1/transfers';

  @override
  Future<Result<TransferDetail>> transfer(String id) => guardRequest(() async {
    final response = await _dio.get<Object?>(
      '$path/${Uri.encodeComponent(id)}',
    );
    return transferFromJson(asJsonMap(unwrapData(response.data)));
  });

  @override
  Future<Result<TransferDetail>> record(NewTransfer transfer) =>
      guardRequest(() async {
        final response = await _dio.post<Object?>(
          path,
          data: <String, Object?>{
            'kind': transferKindName(transfer.kind),
            'amountCents': transfer.amount.cents,
            'fromAccountId': transfer.fromAccountId,
            'toAccountId': transfer.toAccountId,
          },
        );
        return transferFromJson(asJsonMap(unwrapData(response.data)));
      });

  /// The one page statement the server renders for the transfer.
  @override
  Future<Result<LocalFile>> document(String id) => guardRequest(
    () => downloadFile(
      _dio,
      '$path/${Uri.encodeComponent(id)}/document',
      fallbackName: 'transferencia-$id.pdf',
    ),
  );
}
