import 'dart:async';
import 'dart:convert';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:local_auth/local_auth.dart';

import '../config/app_config.dart';
import '../models/models.dart';
import '../network/api_client.dart';
import '../network/api_error.dart';
import '../notifications/local_notification_service.dart';
import '../realtime/realtime_service.dart';
import '../services/device_identity_service.dart';
import '../storage/preferences_storage.dart';
import '../storage/token_storage.dart';

enum ConnectionPhase { connected, reconnecting, offline }

class AppState {
  const AppState({
    this.isBootstrapping = true,
    this.locale = const Locale('en'),
    this.themeMode = ThemeMode.dark,
    this.serverHost = 'http://46.185.128.165:3000',
    this.deviceId = '',
    this.deviceMac = '',
    this.user,
    this.biometricEnabled = false,
    this.hasPersistedSession = false,
    this.rememberMe = true,
    this.networkOnline = true,
    this.backendReachable = true,
    this.socketConnected = false,
    this.socketReconnecting = false,
    this.dashboard,
    this.systemStatus,
    this.activeRequests = const [],
    this.spaces = const [],
    this.vehicles = const [],
    this.alarms = const [],
    this.notifications = const [],
  });

  final bool isBootstrapping;
  final Locale locale;
  final ThemeMode themeMode;
  final String serverHost;
  final String deviceId;
  final String deviceMac;
  final User? user;
  final bool biometricEnabled;
  final bool hasPersistedSession;
  final bool rememberMe;
  final bool networkOnline;
  final bool backendReachable;
  final bool socketConnected;
  final bool socketReconnecting;
  final DashboardSummary? dashboard;
  final SystemStatus? systemStatus;
  final List<ParkingRequest> activeRequests;
  final List<ParkingSpace> spaces;
  final List<Vehicle> vehicles;
  final List<Alarm> alarms;
  final List<AppNotification> notifications;

  ConnectionPhase get connectionPhase {
    if (!networkOnline) return ConnectionPhase.offline;
    if (backendReachable && socketConnected) return ConnectionPhase.connected;
    if (socketReconnecting || backendReachable) return ConnectionPhase.reconnecting;
    return ConnectionPhase.offline;
  }

  bool get isAuthenticated => user != null;

  int get unreadNotificationsCount =>
      notifications.where((n) => !n.read).length;

  int get activeAlarmsCount =>
      alarms.where((a) => a.status != 'RESOLVED').length;

  /// True only when network, backend, and industrial controller are all live
  /// and safe for command dispatch.
  bool get canDispatchCommands =>
      networkOnline &&
      backendReachable &&
      (systemStatus?.canAcceptCommands ?? false);

  AppState copyWith({
    bool? isBootstrapping,
    Locale? locale,
    ThemeMode? themeMode,
    String? serverHost,
    String? deviceId,
    String? deviceMac,
    User? user,
    bool clearUser = false,
    bool? biometricEnabled,
    bool? hasPersistedSession,
    bool? rememberMe,
    bool? networkOnline,
    bool? backendReachable,
    bool? socketConnected,
    bool? socketReconnecting,
    DashboardSummary? dashboard,
    SystemStatus? systemStatus,
    List<ParkingRequest>? activeRequests,
    List<ParkingSpace>? spaces,
    List<Vehicle>? vehicles,
    List<Alarm>? alarms,
    List<AppNotification>? notifications,
  }) =>
      AppState(
        isBootstrapping: isBootstrapping ?? this.isBootstrapping,
        locale: locale ?? this.locale,
        themeMode: themeMode ?? this.themeMode,
        serverHost: serverHost ?? this.serverHost,
        deviceId: deviceId ?? this.deviceId,
        deviceMac: deviceMac ?? this.deviceMac,
        user: clearUser ? null : (user ?? this.user),
        biometricEnabled: biometricEnabled ?? this.biometricEnabled,
        hasPersistedSession: hasPersistedSession ?? this.hasPersistedSession,
        rememberMe: rememberMe ?? this.rememberMe,
        networkOnline: networkOnline ?? this.networkOnline,
        backendReachable: backendReachable ?? this.backendReachable,
        socketConnected: socketConnected ?? this.socketConnected,
        socketReconnecting: socketReconnecting ?? this.socketReconnecting,
        dashboard: dashboard ?? this.dashboard,
        systemStatus: systemStatus ?? this.systemStatus,
        activeRequests: activeRequests ?? this.activeRequests,
        spaces: spaces ?? this.spaces,
        vehicles: vehicles ?? this.vehicles,
        alarms: alarms ?? this.alarms,
        notifications: notifications ?? this.notifications,
      );
}

class AppController extends StateNotifier<AppState> {
  AppController({
    PreferencesStorage? preferences,
    TokenStorage? tokenStorage,
    RealtimeService? realtimeService,
    bool autoBootstrap = true,
  })  : _prefs = preferences ?? PreferencesStorage(),
        _tokenStorage = tokenStorage ?? SecureTokenStorage(),
        _realtime = realtimeService ?? RealtimeService(),
        super(AppState(serverHost: AppConfig.defaultHost)) {
    _api = ApiClient(
      tokenStorage: _tokenStorage,
      initialHost: state.serverHost,
      onSessionExpired: _handleSessionExpired,
      onBackendReachabilityChanged: (reachable) {
        if (mounted && state.backendReachable != reachable) {
          state = state.copyWith(backendReachable: reachable);
        }
      },
    );
    _bindRealtimeStreams();
    if (autoBootstrap) {
      bootstrap();
    }
  }

  final PreferencesStorage _prefs;
  final TokenStorage _tokenStorage;
  final RealtimeService _realtime;
  late final ApiClient _api;
  StreamSubscription<List<ConnectivityResult>>? _connSub;
  final List<StreamSubscription<dynamic>> _rtSubs = [];
  Timer? _autoRefreshTimer;

  ApiClient get api => _api;

  Future<void> bootstrap() async {
    try {
      await LocalNotificationService.instance.init();
      final locale = await _prefs.getLocale();
      final themeMode = await _prefs.getThemeMode();
      var host = await _prefs.getServerHost();
      if (kIsWeb) {
        // On Web / iOS Safari PWA, always follow the current browser origin when
        // served by the backend (prevents stale saved hosts or HTTPS->HTTP mixed content).
        final webOrigin = AppConfig.platformDefaultHost;
        final savedInvalidForWeb = host.contains('trycloudflare.com') ||
            (webOrigin.startsWith('https://') && host.startsWith('http://')) ||
            (!Uri.base.host.endsWith('github.io') && host != webOrigin);
        if (savedInvalidForWeb) {
          host = webOrigin;
          await _prefs.setServerHost(host);
        }
      } else if (host.contains('trycloudflare.com')) {
        // Auto-migrate any expired temporary trycloudflare.com URL to Public IP (46.185.128.165:3000)
        host = AppConfig.defaultHost;
        await _prefs.setServerHost(host);
      }
      final bio = await _prefs.getBiometricEnabled();
      final remember = await _prefs.getRememberMe();
      final hasPersisted = await _tokenStorage.hasPersistedSession();
      final identity = await DeviceIdentityService.resolve(_prefs);
      final devId = identity.deviceId;
      final devMac = identity.macAddress;

      _api.updateHost(host);
      _api.updateDeviceIdentity(deviceId: devId, deviceMac: devMac);
      state = state.copyWith(
        locale: locale,
        themeMode: themeMode,
        serverHost: host,
        deviceId: devId,
        deviceMac: devMac,
        biometricEnabled: bio,
        rememberMe: remember,
        hasPersistedSession: hasPersisted,
      );

      _listenConnectivity();
      _startAutoRefreshTimer();

      // Auto-select working IP on startup: try Public IP (46.185.128.165:3000) first,
      // then Local IP (192.168.0.30:3000), and lock the working IP into the app URL!
      await _autoSelectBestHost();

      // If biometric unlock is not required immediately and a valid token exists,
      // restore the session automatically.
      final stored = await _tokenStorage.read();
      if (stored != null && !bio) {
        await restoreSession();
      }
    } catch (_) {
      // Safe fallback
    } finally {
      if (mounted) {
        state = state.copyWith(isBootstrapping: false);
      }
    }
  }

  void _startAutoRefreshTimer() {
    _autoRefreshTimer?.cancel();
    _autoRefreshTimer = Timer.periodic(const Duration(seconds: 5), (_) {
      if (mounted && state.isAuthenticated && state.networkOnline) {
        unawaited(refreshSpacesSilent());
        unawaited(refreshDashboardSilent());
        unawaited(refreshActiveRequestsSilent());
      }
    });
  }

  void _listenConnectivity() {
    try {
      _connSub?.cancel();
      _connSub = Connectivity().onConnectivityChanged.listen((results) {
        final online = results.any((r) => r != ConnectivityResult.none);
        if (mounted) {
          state = state.copyWith(networkOnline: online);
          if (online) {
            unawaited(_autoSelectBestHost().then((_) {
              if (mounted && state.isAuthenticated) {
                refreshAllData();
              }
            }));
          }
        }
      });
    } catch (_) {}
  }

  void _bindRealtimeStreams() {
    for (final s in _rtSubs) {
      s.cancel();
    }
    _rtSubs.clear();

    _rtSubs.add(
      _realtime.connectedStream.listen((connected) {
        if (mounted) {
          state = state.copyWith(
            socketConnected: connected,
            socketReconnecting: connected ? false : state.socketReconnecting,
            backendReachable: connected ? true : state.backendReachable,
          );
        }
      }),
    );

    _rtSubs.add(
      _realtime.reconnectingStream.listen((reconnecting) {
        if (mounted) {
          state = state.copyWith(socketReconnecting: reconnecting);
        }
      }),
    );

    _rtSubs.add(
      _realtime.systemStatusStream.listen((sys) {
        if (!mounted) return;
        state = state.copyWith(
          systemStatus: sys,
          backendReachable: true,
          dashboard: state.dashboard?.copyWith(system: sys, isCached: false),
        );
      }),
    );

    _rtSubs.add(
      _realtime.requestStream.listen((req) {
        if (!mounted) return;
        final list = [...state.activeRequests];
        final idx = list.indexWhere((r) => r.id == req.id);
        if (idx >= 0) {
          list[idx] = req;
        } else {
          list.insert(0, req);
        }
        state = state.copyWith(activeRequests: list);
        refreshDashboardSilent();
        refreshVehiclesSilent();
      }),
    );

    _rtSubs.add(
      _realtime.spaceUpdatedStream.listen((space) {
        if (!mounted) return;
        final list = [...state.spaces];
        final idx = list.indexWhere((s) => s.id == space.id);
        if (idx >= 0) {
          list[idx] = space;
        } else {
          list.add(space);
        }
        state = state.copyWith(spaces: list);
        refreshDashboardSilent();
      }),
    );

    _rtSubs.add(
      _realtime.alarmStream.listen((alarm) {
        if (!mounted) return;
        final list = [...state.alarms];
        final idx = list.indexWhere((a) => a.id == alarm.id);
        final isNew = idx < 0;
        if (idx >= 0) {
          list[idx] = alarm;
        } else {
          list.insert(0, alarm);
        }
        state = state.copyWith(alarms: list);
        if (isNew && alarm.isActive) {
          LocalNotificationService.instance.showAlarmAlert(alarm);
        }
        refreshDashboardSilent();
      }),
    );

    _rtSubs.add(
      _realtime.notificationStream.listen((notif) {
        if (!mounted) return;
        final list = [
          notif,
          ...state.notifications.where((n) => n.id != notif.id),
        ];
        state = state.copyWith(notifications: list);
        LocalNotificationService.instance.showAppNotification(notif);
      }),
    );
  }

  Future<void> setLocale(Locale locale) async {
    state = state.copyWith(locale: locale);
    await _prefs.setLocale(locale);
    if (state.isAuthenticated) {
      try {
        await _api.updateMe(language: locale.languageCode);
      } catch (_) {}
    }
  }

  Future<void> setThemeMode(ThemeMode mode) async {
    state = state.copyWith(themeMode: mode);
    await _prefs.setThemeMode(mode);
  }

  Future<void> setServerHost(String host) async {
    final normalized = AppConfig.normalizeHost(host);
    _api.updateHost(normalized);
    await _prefs.setServerHost(normalized);
    state = state.copyWith(serverHost: normalized);
    if (state.isAuthenticated) {
      await _connectRealtime();
      await refreshAllData();
    }
  }

  Future<void> resetServerHost() async {
    await _prefs.resetServerHost();
    final def = AppConfig.defaultHost;
    _api.updateHost(def);
    state = state.copyWith(serverHost: def);
  }

  Future<void> setDeviceMac(String mac) async {
    final norm = mac.trim().toUpperCase();
    await _prefs.setDeviceMac(norm);
    _api.updateDeviceIdentity(deviceMac: norm);
    state = state.copyWith(deviceMac: norm);
  }

  Future<void> setBiometricEnabled(bool enabled) async {
    await _prefs.setBiometricEnabled(enabled);
    if (!enabled) {
      await _prefs.setQuickPin(null);
    } else {
      final currentTokens = await _tokenStorage.read();
      if (currentTokens != null) {
        await _tokenStorage.save(currentTokens, persist: true);
      }
    }
    state = state.copyWith(
      biometricEnabled: enabled,
      hasPersistedSession: await _tokenStorage.hasPersistedSession(),
    );
  }

  String? _sessionUsername;
  String? _sessionPassword;

  static String _sealWebVault(String username, String password, String pin) {
    final payload = utf8.encode('APV1:${jsonEncode({'u': username, 'p': password})}');
    final key = utf8.encode('AutoPark-PIN-Vault:$pin');
    final out = List<int>.generate(
      payload.length,
      (i) => payload[i] ^ key[i % key.length],
    );
    return base64Encode(out);
  }

  static (String, String)? _openWebVault(String vault, String pin) {
    try {
      final raw = base64Decode(vault);
      final key = utf8.encode('AutoPark-PIN-Vault:$pin');
      final dec = List<int>.generate(
        raw.length,
        (i) => raw[i] ^ key[i % key.length],
      );
      final text = utf8.decode(dec);
      if (!text.startsWith('APV1:')) return null;
      final map = jsonDecode(text.substring(5)) as Map<String, dynamic>;
      final u = (map['u'] as String? ?? '').trim();
      final p = map['p'] as String? ?? '';
      if (u.isEmpty || p.isEmpty) return null;
      return (u, p);
    } catch (_) {
      return null;
    }
  }

  Future<void> setQuickPin(String pin) async {
    final cleanPin = pin.trim();
    await _prefs.setQuickPin(cleanPin);
    await _prefs.setBiometricEnabled(true);
    // Ensure current session tokens are persisted so Quick Unlock works immediately on reload
    final currentTokens = await _tokenStorage.read();
    if (currentTokens != null) {
      await _tokenStorage.save(currentTokens, persist: true);
    }
    // Also seal current credentials with the user's PIN so Quick Unlock on Web
    // continues working seamlessly even after Sign Out or 15-min inactivity timeout.
    final uname = _sessionUsername ?? state.user?.username;
    if (kIsWeb &&
        uname != null &&
        uname.isNotEmpty &&
        _sessionPassword != null &&
        _sessionPassword!.isNotEmpty) {
      await _prefs.setQuickPinVault(
        _sealWebVault(uname, _sessionPassword!, cleanPin),
      );
    }
    state = state.copyWith(
      biometricEnabled: true,
      hasPersistedSession: await _tokenStorage.hasPersistedSession(),
    );
  }

  Future<bool> loginWithQuickPin(String pin) async {
    final cleanPin = pin.trim();
    final saved = await _prefs.getQuickPin();
    if (saved == null || saved != cleanPin) return false;
    final restored = await restoreSession(throwOnAuthError: false);
    if (restored) return true;
    // Fallback: if the user signed out or the 15-min session expired, re-authenticate
    // cleanly using the PIN-sealed vault credentials.
    final vault = await _prefs.getQuickPinVault();
    if (vault != null && vault.isNotEmpty) {
      final creds = _openWebVault(vault, cleanPin);
      if (creds != null) {
        await login(username: creds.$1, password: creds.$2, rememberMe: true);
        return true;
      }
    }
    return false;
  }

  /// Smart Wi-Fi vs 4G/5G Auto-Connection:
  /// - On Wi-Fi: checks Local Company IP (192.168.0.30:3000) first, then Public IP (46.185.128.165:3000).
  /// - On 4G/5G: checks Public IP (46.185.128.165:3000) first, then Local IP (192.168.0.30:3000).
  /// Locks the first reachable IP as the active & saved Backend Server URL.
  Future<void> _autoSelectBestHost() async {
    // On Web (Safari/Chrome), keep the browser origin URL.
    if (kIsWeb) return;
    bool isWifi = false;
    try {
      final results = await Connectivity().checkConnectivity();
      isWifi = results.contains(ConnectivityResult.wifi) ||
          results.contains(ConnectivityResult.ethernet);
    } catch (_) {}

    const publicIp = 'http://46.185.128.165:3000';
    const localIp = 'http://192.168.0.30:3000';
    final candidates = isWifi
        ? <String>[localIp, publicIp]
        : <String>[publicIp, localIp];

    for (final host in candidates) {
      try {
        final timeoutMs = (isWifi && host == localIp) ? 1500 : 2500;
        await _api.checkHealth(host).timeout(Duration(milliseconds: timeoutMs));
        _api.updateHost(host);
        await _prefs.setServerHost(host);
        if (mounted && state.serverHost != host) {
          state = state.copyWith(serverHost: host, backendReachable: true);
        }
        return;
      } catch (_) {
        // Try next IP in priority order
      }
    }
  }

  Future<String?> _discoverReachableHost() async {
    final current = AppConfig.normalizeHost(state.serverHost);
    final candidates = AppConfig.fallbackHosts
        .map(AppConfig.normalizeHost)
        .where((h) => h != current)
        .toList();
    if (candidates.isEmpty) return null;

    for (final host in candidates) {
      try {
        await _api.checkHealth(host).timeout(const Duration(milliseconds: 2500));
        return host;
      } catch (_) {
        // Try next IP in priority order
      }
    }
    return null;
  }

  static const _kSavedPassKey = 'autopark_saved_password_v2';
  static const _credSecureStorage = FlutterSecureStorage(
    aOptions: AndroidOptions(
      encryptedSharedPreferences: true,
      resetOnError: true,
    ),
    iOptions: IOSOptions(
      accessibility: KeychainAccessibility.first_unlock_this_device,
    ),
  );

  Future<String?> getSavedUsername() => _prefs.getSavedUsername();

  Future<bool> hasSavedBiometricCredentials() async {
    if (kIsWeb) return false;
    try {
      final u = await _prefs.getSavedUsername();
      if (u == null || u.isEmpty) return false;
      final p = await _credSecureStorage.read(key: _kSavedPassKey);
      return p != null && p.isNotEmpty;
    } catch (_) {
      return false;
    }
  }

  Future<void> _saveLoginCredentials({
    required String username,
    required String password,
    required bool rememberMe,
  }) async {
    try {
      if (rememberMe) {
        await _prefs.setSavedUsername(username.trim());
        if (!kIsWeb) {
          await _credSecureStorage.write(key: _kSavedPassKey, value: password);
        }
      } else {
        await _prefs.setSavedUsername(null);
        if (!kIsWeb) {
          await _credSecureStorage.delete(key: _kSavedPassKey);
        }
      }
    } catch (_) {
      // Never block login on storage errors
    }
  }

  Future<void> login({
    required String username,
    required String password,
    required bool rememberMe,
  }) async {
    await _prefs.setRememberMe(rememberMe);
    late final User user;
    try {
      final res = await _api.login(
        username: username,
        password: password,
        rememberMe: rememberMe,
      );
      user = res.$1;
    } on ApiError catch (e) {
      if (!e.isNetworkError || kIsWeb) rethrow;
      final reachable = await _discoverReachableHost();
      if (reachable == null) rethrow;
      _api.updateHost(reachable);
      await _prefs.setServerHost(reachable);
      if (mounted) {
        state = state.copyWith(serverHost: reachable);
      }
      final retry = await _api.login(
        username: username,
        password: password,
        rememberMe: rememberMe,
      );
      user = retry.$1;
    }
    // Persist username & secure password BEFORE updating auth state so LoginScreen
    // unmounting can never interrupt credential persistence on Android, iOS, or Web.
    _sessionUsername = username.trim();
    _sessionPassword = password;
    await _saveLoginCredentials(
      username: username,
      password: password,
      rememberMe: rememberMe,
    );
    if (kIsWeb && state.biometricEnabled) {
      final existingPin = await _prefs.getQuickPin();
      if (existingPin != null && existingPin.length >= 4) {
        await _prefs.setQuickPinVault(
          _sealWebVault(username.trim(), password, existingPin),
        );
      }
    }
    await _prefs.cacheUser(user);
    final hasPersisted = await _tokenStorage.hasPersistedSession();
    state = state.copyWith(
      user: user,
      rememberMe: rememberMe,
      hasPersistedSession: hasPersisted,
      backendReachable: true,
    );
    await _connectRealtime();
    await refreshAllData();
  }

  Future<bool> verifyBiometricsHardware({
    required String localizedReason,
  }) async {
    if (kIsWeb) return true;
    final auth = LocalAuthentication();
    final canCheck =
        await auth.canCheckBiometrics || await auth.isDeviceSupported();
    if (!canCheck) return false;
    return auth.authenticate(
      localizedReason: localizedReason,
      options: const AuthenticationOptions(
        biometricOnly: false,
        stickyAuth: true,
      ),
    );
  }

  Future<bool> loginWithBiometrics({
    required String localizedReason,
    String? fallbackUsername,
    String? fallbackPassword,
  }) async {
    final auth = LocalAuthentication();
    final canCheck =
        await auth.canCheckBiometrics || await auth.isDeviceSupported();
    if (!canCheck) return false;
    final didAuth = await auth.authenticate(
      localizedReason: localizedReason,
      options: const AuthenticationOptions(
        biometricOnly: false,
        stickyAuth: true,
      ),
    );
    if (!didAuth) return false;
    // Allow iOS Face ID / Android biometric sheet to dismiss before network calls
    await Future<void>.delayed(const Duration(milliseconds: 250));
    await _autoSelectBestHost();
    final restored = await restoreSession();
    if (restored) return true;
    // If previous session expired (e.g. 15-min inactivity lock, sign-out, or server restart),
    // seamlessly re-authenticate using the Keystore/Keychain-saved credentials.
    String? u = fallbackUsername;
    String? p = fallbackPassword;
    if ((u == null || u.isEmpty) || (p == null || p.isEmpty)) {
      try {
        u = await _prefs.getSavedUsername();
        p = await _credSecureStorage.read(key: _kSavedPassKey);
        if (p == null || p.isEmpty) {
          p = await _credSecureStorage.read(key: 'autopark_saved_password');
        }
      } catch (_) {}
    }
    if (u != null && u.isNotEmpty && p != null && p.isNotEmpty) {
      await login(
        username: u,
        password: p,
        rememberMe: true,
      );
      return true;
    }
    return false;
  }

  Future<bool> restoreSession({bool throwOnAuthError = false}) async {
    try {
      final tokens = await _tokenStorage.read();
      if (tokens == null) return false;
      User user;
      try {
        user = await _api.getMe();
      } on ApiError catch (e) {
        if (e.statusCode == 401 &&
            (e.code == 'SESSION_EXPIRED_INACTIVITY' ||
                e.code == 'SESSION_REPLACED')) {
          rethrow;
        }
        // Access token may have expired while app was closed — refresh token first!
        final refreshed = await _api.refreshTokensSingleFlight();
        if (refreshed == null) rethrow;
        user = await _api.getMe();
      } catch (_) {
        // Access token may have expired while app was closed — refresh token first!
        final refreshed = await _api.refreshTokensSingleFlight();
        if (refreshed == null) rethrow;
        user = await _api.getMe();
      }
      await _prefs.cacheUser(user);
      state = state.copyWith(
        user: user,
        backendReachable: true,
        hasPersistedSession: await _tokenStorage.hasPersistedSession(),
      );
      await _connectRealtime();
      await refreshAllData();
      return true;
    } on ApiError catch (e) {
      if (e.statusCode == 401 || e.statusCode == 409) {
        await _tokenStorage.clear();
        state = state.copyWith(hasPersistedSession: false);
        if (throwOnAuthError) rethrow;
        return false;
      }
      if (throwOnAuthError) rethrow;
      return _restoreOfflineCache();
    } catch (_) {
      return _restoreOfflineCache();
    }
  }

  Future<bool> _restoreOfflineCache() async {
    final cachedUser = await _prefs.getCachedUser();
    final cachedDash = await _prefs.getCachedDashboard();
    final cachedSpaces = await _prefs.getCachedSpaces();
    final cachedVehicles = await _prefs.getCachedVehicles();
    if (cachedUser != null) {
      state = state.copyWith(
        user: cachedUser,
        backendReachable: false,
        dashboard: cachedDash,
        systemStatus: cachedDash?.system ?? SystemStatus.offlineFallback(),
        spaces: cachedSpaces,
        vehicles: cachedVehicles,
      );
      // Immediately reconnect & sync in background so buttons never stay stuck disabled
      unawaited(_connectRealtime());
      unawaited(refreshAllData());
      return true;
    }
    return false;
  }

  Future<void> _connectRealtime() async {
    final tokens = await _tokenStorage.read();
    if (tokens == null) return;
    _realtime.connect(
      host: state.serverHost,
      accessToken: tokens.accessToken,
      onTokenExpired: () async {
        final next = await _api.refreshTokensSingleFlight();
        return next?.accessToken;
      },
    );
  }

  Future<void> refreshAllData() async {
    if (!state.isAuthenticated) return;
    await Future.wait([
      refreshDashboardSilent(),
      refreshActiveRequestsSilent(),
      refreshSpacesSilent(),
      refreshVehiclesSilent(),
      if (state.user!.canViewAlarms) refreshAlarmsSilent(),
      refreshNotificationsSilent(),
    ]);
  }

  Future<void> refreshDashboardSilent() async {
    try {
      final dash = await _api.getDashboard();
      await _prefs.cacheDashboard(dash);
      if (mounted) {
        state = state.copyWith(
          dashboard: dash,
          systemStatus: dash.system,
          backendReachable: true,
        );
      }
    } catch (_) {
      final cached = await _prefs.getCachedDashboard();
      if (mounted && cached != null && state.dashboard == null) {
        state = state.copyWith(
          dashboard: cached,
          systemStatus: cached.system,
          backendReachable: false,
        );
      }
    }
  }

  Future<void> refreshActiveRequestsSilent() async {
    try {
      final page = await _api.getRequests(active: true, limit: 25);
      if (mounted) {
        state = state.copyWith(activeRequests: page.items);
      }
    } catch (_) {}
  }

  Future<void> refreshSpacesSilent() async {
    try {
      final spaces = await _api.getSpaces();
      await _prefs.cacheSpaces(spaces);
      if (mounted) {
        state = state.copyWith(spaces: spaces);
      }
    } catch (_) {
      final cached = await _prefs.getCachedSpaces();
      if (mounted && cached.isNotEmpty && state.spaces.isEmpty) {
        state = state.copyWith(spaces: cached);
      }
    }
  }

  Future<void> refreshVehiclesSilent() async {
    try {
      final vehicles = await _api.getVehicles();
      await _prefs.cacheVehicles(vehicles);
      if (mounted) {
        state = state.copyWith(vehicles: vehicles);
      }
    } catch (_) {
      final cached = await _prefs.getCachedVehicles();
      if (mounted && cached.isNotEmpty && state.vehicles.isEmpty) {
        state = state.copyWith(vehicles: cached);
      }
    }
  }

  Future<void> refreshAlarmsSilent() async {
    try {
      final res = await _api.getAlarms(limit: 50);
      if (mounted) {
        state = state.copyWith(alarms: res.items);
      }
    } catch (_) {}
  }

  Future<void> refreshNotificationsSilent() async {
    try {
      final res = await _api.getNotifications();
      if (mounted) {
        state = state.copyWith(notifications: res.items);
      }
    } catch (_) {}
  }

  void upsertRequest(ParkingRequest request) {
    final list = [...state.activeRequests];
    final idx = list.indexWhere((r) => r.id == request.id);
    if (idx >= 0) {
      list[idx] = request;
    } else {
      list.insert(0, request);
    }
    state = state.copyWith(activeRequests: list);
  }

  void updateUser(User user) {
    state = state.copyWith(user: user);
    _prefs.cacheUser(user);
  }

  Future<Map<String, dynamic>> fetchLiveSensors() => _api.getLiveSensors();

  Future<Map<String, dynamic>> executeEmergencyRecovery(String action) async {
    final res = await _api.executeEmergencyRecovery(action);
    await refreshDashboardSilent();
    return res;
  }

  Future<Map<String, dynamic>> pauseLift() =>
      executeEmergencyRecovery('PAUSE_LIFT');

  Future<Map<String, dynamic>> resumeLift() =>
      executeEmergencyRecovery('RESUME_LIFT');

  Future<Map<String, dynamic>> getSessionLock() => _api.getSessionLock();

  Future<Map<String, dynamic>> touchSessionLock() => _api.touchSessionLock();

  Future<Map<String, dynamic>> forceReleaseSessionLock() =>
      _api.forceReleaseSessionLock();

  /// Resets all PLC sensors/alarms (SAFE_RESET) and clears all 12 bays (L11..L43)
  /// in both PLC ParkDB [DB2] and PostgreSQL via dedicated safe recovery action
  /// (works for Regular Employees as well as Admins).
  Future<void> resetAllBaysAndSensors() async {
    await _api.executeEmergencyRecovery('RESET_ALL_BAYS');
    await refreshAllData();
  }

  Future<Map<String, dynamic>> sendManualControl(
    String controlKey,
    bool active,
  ) =>
      _api.sendManualControl(controlKey, active);

  Future<Map<String, dynamic>> writeLivePlcTag(
    String address,
    dynamic value, {
    int pulseMs = 0,
  }) =>
      _api.writeLivePlcTag(address, value, pulseMs: pulseMs);

  /// Mirrors the exact Desktop AutoPark.exe (Pages.cs) TIA Portal V17 Auto Handshake
  /// so ParkIO_Data.Auto_DB (DB1,X0.3) stays latched ON and never drops out.
  Future<void> dispatchExeAutoHandshake({
    required String spaceNumber,
    required bool isPark,
  }) async {
    final m = RegExp(r'L?([1-4])([1-3])', caseSensitive: false)
        .firstMatch(spaceNumber.trim());
    if (m == null) return;
    final lane = int.parse(m.group(1)!);
    final level = int.parse(m.group(2)!);

    Future<void> safeWrite(String addr, dynamic val) async {
      try {
        await _api.writeLivePlcTag(addr, val, pulseMs: 0);
      } catch (_) {
        // Ignore if user role lacks raw PLC write permission; backend handles it.
      }
    }

    // Match Desktop Pages.cs 400ms settle after REST request dispatch
    await Future<void>.delayed(const Duration(milliseconds: 400));

    // Clear any leftover cancel/manual/logoff bits BEFORE latching Auto_DB (OB1 Network 9)
    await safeWrite('M3.1', false);       // cancel_this_step = 0
    await safeWrite('DB1,X1.1', false);   // Man_Pump = 0
    await safeWrite('DB1,X1.2', false);   // Man_Wall = 0
    await safeWrite('DB1,X1.3', false);   // Man_Up = 0
    await safeWrite('DB1,X1.4', false);   // Man_Down = 0
    await safeWrite('DB1,X1.5', false);   // Man_Cutoff = 0
    await safeWrite('DB1,X2.6', false);   // User_Logoff = 0
    await safeWrite('DB1,X0.5', false);   // Manual_DB = 0
    await safeWrite('DB1,X2.7', false);   // Sim Manual = 0
    await safeWrite('M0.3', false);       // manual_action = 0
    await safeWrite('M0.4', false);       // Accept_action_manual = 0
    await safeWrite('DB1,X0.3', true);    // Auto_DB = 1 (LATCHED)

    // Step A: Write exact Lane_Number (DB2,B3) & Level_Number (DB2,B4) & Park_IN/OUT
    await safeWrite('DB2,B3', lane);
    await safeWrite('DB2,B4', level);
    if (isPark) {
      await safeWrite('M3.${3 + lane}', true); // Lane1..4_check_location
      await safeWrite('DB2,X2.6', false);      // Park_OUT_START = 0
      await safeWrite('DB2,X2.5', true);       // Park_IN_START = 1
      await safeWrite('DB2,X6.4', false);      // Park_OUT = 0
      await safeWrite('DB2,X6.3', true);       // Park_IN = 1
    } else {
      await safeWrite('DB2,X2.5', false);      // Park_IN_START = 0
      await safeWrite('DB2,X2.6', true);       // Park_OUT_START = 1
      await safeWrite('DB2,X6.3', false);      // Park_IN = 0
      await safeWrite('DB2,X6.4', true);       // Park_OUT = 1
    }

    // Step B: Exact TIA Portal Page 103 (Step1_Ready=1) -> 250ms -> Page 108 (Step1_Start=1, Step1_Ready=0)
    await safeWrite('DB2,X5.4', true);
    await Future<void>.delayed(const Duration(milliseconds: 250));
    await safeWrite('M10.0', true);
    await safeWrite('DB2,X5.4', false);
  }

  Future<void> logout() async {
    _realtime.disconnect();
    await _api.logout();
    await _prefs.clearSessionCache();
    if (mounted) {
      state = state.copyWith(
        clearUser: true,
        hasPersistedSession: false,
        activeRequests: const [],
        alarms: const [],
        notifications: const [],
      );
    }
  }

  void _handleSessionExpired() {
    _realtime.disconnect();
    if (mounted) {
      state = state.copyWith(clearUser: true);
    }
  }

  @override
  void dispose() {
    _autoRefreshTimer?.cancel();
    _connSub?.cancel();
    for (final s in _rtSubs) {
      s.cancel();
    }
    _realtime.dispose();
    super.dispose();
  }
}

final appControllerProvider =
    StateNotifierProvider<AppController, AppState>((ref) {
  return AppController();
});
