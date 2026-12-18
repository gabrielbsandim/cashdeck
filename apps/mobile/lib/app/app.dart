import 'dart:async';

import 'package:cashdeck/app/router/app_router.dart';
import 'package:cashdeck/app/router/app_routes.dart';
import 'package:cashdeck/core/security/app_lock.dart';
import 'package:cashdeck/core/security/safe_mode.dart';
import 'package:cashdeck/core/session/server_session.dart';
import 'package:cashdeck/core/share/share_intake.dart';
import 'package:cashdeck/core/theme/app_theme.dart';
import 'package:cashdeck/core/widgets/layout/cd_bottom_inset.dart';
import 'package:cashdeck/features/alerts/presentation/push_listener.dart';
import 'package:cashdeck/features/card_notifications/presentation/resume_card_notifications.dart';
import 'package:cashdeck/features/home_widget/presentation/home_widget_sync.dart';
import 'package:cashdeck/l10n/generated/app_localizations.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

class CashdeckApp extends ConsumerStatefulWidget {
  const new({super.key});

  static const fallbackLocale = Locale('pt');

  /// The device language when the app speaks it, Portuguese otherwise.
  static Locale resolveLocale(Locale? device, Iterable<Locale> supported) {
    final match = supported
        .where((locale) => locale.languageCode == device?.languageCode)
        .firstOrNull;
    return match ?? fallbackLocale;
  }

  @override
  ConsumerState<CashdeckApp> createState() => _CashdeckAppState();
}

class _CashdeckAppState extends ConsumerState<CashdeckApp> {
  late final AppLifecycleListener _lifecycle;
  StreamSubscription<SharedContent>? _shared;

  /// Where an alert tapped while locked leads, once unlocked.
  String? _afterUnlock;

  @override
  void initState() {
    super.initState();
    final lock = ref.read(appLockProvider.notifier);
    final safeMode = ref.read(safeModeProvider.notifier);
    _lifecycle = AppLifecycleListener(
      onHide: lock.hidden,
      onShow: () {
        lock.shown();
        safeMode.check().ignore();
      },
    );
    safeMode.check().ignore();
    clearHomeWidgetOnSignOut(ref);
    enableHomeWidgetRefresh(ref);
    resumeCardNotificationsOnSignIn(ref);
    _shared = ref.read(shareIntakeProvider).received().listen(_open);
  }

  void _open(SharedContent content) {
    final (Object extra, path) = switch (content) {
      SharedFile(:final file) => (file, AppRoutes.sharedFile),
      SharedText(:final text) => (text, AppRoutes.pasteCode),
    };
    ref.read(appRouterProvider).push(path, extra: extra).ignore();
  }

  /// The tap can arrive before onShow, so the idle check runs here first;
  /// otherwise the lock would come after and drop the screen.
  void _openAlert(String location) {
    ref.read(appLockProvider.notifier).shown();
    if (ref.read(appLockProvider)) {
      _afterUnlock = location;
      return;
    }
    ref.read(appRouterProvider).go(location);
  }

  void _unlocked() {
    final location = _afterUnlock;
    _afterUnlock = null;
    if (location == null) return;
    ref.read(appRouterProvider).go(location);
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _shared?.cancel().ignore();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    ref
      ..listen(appLockProvider, (_, locked) {
        if (!locked) _unlocked();
      })
      ..listen(serverSessionProvider, (_, session) {
        if (session == null) _afterUnlock = null;
      });
    return MaterialApp.router(
      onGenerateTitle: (context) => AppLocalizations.of(context).appTitle,
      theme: AppTheme.light(),
      darkTheme: AppTheme.dark(),
      localeResolutionCallback: CashdeckApp.resolveLocale,
      supportedLocales: AppLocalizations.supportedLocales,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      routerConfig: ref.watch(appRouterProvider),
      builder: (_, child) => CdBottomInset(
        child: PushListener(
          onOpen: _openAlert,
          child: child ?? const SizedBox.shrink(),
        ),
      ),
      debugShowCheckedModeBanner: false,
    );
  }
}
