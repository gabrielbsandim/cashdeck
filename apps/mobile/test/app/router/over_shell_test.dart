import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/features/bills/presentation/bill_detail_screen.dart';
import 'package:cashdeck/features/chat/presentation/conversation_screen.dart';
import 'package:cashdeck/features/home/presentation/balances_screen.dart';
import 'package:cashdeck/features/outlook/presentation/net_worth_screen.dart';
import 'package:cashdeck/features/receipts/presentation/receipt_viewer_screen.dart';
import 'package:cashdeck/features/transactions/presentation/transaction_detail_screen.dart';
import 'package:cashdeck/features/transactions/presentation/transfer_detail_screen.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../support/app_harness.dart';

void main() {
  final screens = {
    AppRoutes.billReceipt('bill-condo'): ReceiptViewerScreen,
    AppRoutes.bill('bill-condo'): BillDetailScreen,
    AppRoutes.transaction('tx-1'): TransactionDetailScreen,
    AppRoutes.transfer('transfer-distribution'): TransferDetailScreen,
    AppRoutes.balances: BalancesScreen,
    AppRoutes.netWorth: NetWorthScreen,
  };

  for (final MapEntry(key: location, value: screen) in screens.entries) {
    testWidgets('$location opens over the chat and goes back to it', (
      tester,
    ) async {
      final app = await pumpRoute(tester, AppRoutes.home);
      app.router.push(AppRoutes.chatNew).ignore();
      await settle(tester);

      app.router.push(location).ignore();
      await settle(tester);
      expect(tester.takeException(), isNull);
      expect(find.byType(screen), findsOneWidget);

      app.router.pop();
      await settle(tester);
      expect(find.byType(screen), findsNothing);
      expect(find.byType(ConversationScreen), findsOneWidget);
    });
  }

  testWidgets('the bill of a sent Pix takes the place of the form', (
    tester,
  ) async {
    final app = await pumpRoute(tester, AppRoutes.home);
    app.router.push(AppRoutes.sendPix).ignore();
    await settle(tester);

    app.router.pushReplacement(AppRoutes.bill('bill-condo')).ignore();
    await settle(tester);
    expect(tester.takeException(), isNull);
    expect(find.byType(BillDetailScreen), findsOneWidget);

    app.router.pop();
    await settle(tester);
    expect(app.location, AppRoutes.home);
  });
}
