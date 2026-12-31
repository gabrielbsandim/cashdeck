import 'dart:math';

final _random = Random.secure();

/// 32 hex characters, sent again on a retry so the server answers once.
String newClientId() =>
    [for (var i = 0; i < 16; i++) _random.nextInt(256).toRadixString(16)]
        .map((byte) => byte.padLeft(2, '0'))
        .join();
