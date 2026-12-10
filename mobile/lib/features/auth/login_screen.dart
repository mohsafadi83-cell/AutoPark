import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/config/app_config.dart';
import '../../core/network/api_error.dart';
import '../../core/providers/app_providers.dart';
import '../../core/theme/app_theme.dart';
import '../../l10n/generated/app_localizations.dart';
import 'server_url_dialog.dart';

class LoginScreen extends ConsumerStatefulWidget {
  const LoginScreen({super.key});

  @override
  ConsumerState<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends ConsumerState<LoginScreen> {
  final _formKey = GlobalKey<FormState>();
  final _usernameCtrl = TextEditingController();
  final _passwordCtrl = TextEditingController();
  bool _obscurePassword = true;
  bool _rememberMe = true;
  bool _submitting = false;
  bool _autoBioTriggered = false;
  String? _errorBanner;
  int _failedAttempts = 0;
  DateTime? _lockoutUntilUtc;

  @override
  void initState() {
    super.initState();
    final st = ref.read(appControllerProvider);
    _rememberMe = st.rememberMe;
    _loadSavedCredentials();
  }

  Future<void> _loadSavedCredentials() async {
    try {
      final notifier = ref.read(appControllerProvider.notifier);
      final savedUser = await notifier.getSavedUsername();
      if (!mounted) return;
      setState(() {
        if (savedUser != null && savedUser.isNotEmpty) {
          _usernameCtrl.text = savedUser;
          _rememberMe = true;
        }
      });
      // On native Android APK / iOS IPA, automatically open the Fingerprint / Face ID
      // sheet once on app launch when biometrics are enabled & a persisted session exists.
      final st = ref.read(appControllerProvider);
      if (!kIsWeb &&
          !_autoBioTriggered &&
          st.biometricEnabled &&
          st.hasPersistedSession) {
        _autoBioTriggered = true;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && !_submitting) {
            _unlockBiometric();
          }
        });
      }
    } catch (_) {
      // Ignore storage read failures in headless test environments
    }
  }

  @override
  void dispose() {
    _usernameCtrl.dispose();
    _passwordCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (!_formKey.currentState!.validate()) return;
    final isAr = Localizations.localeOf(context).languageCode == 'ar';
    if (_lockoutUntilUtc != null && DateTime.now().toUtc().isBefore(_lockoutUntilUtc!)) {
      final rem = _lockoutUntilUtc!.difference(DateTime.now().toUtc()).inSeconds.clamp(1, 60);
      setState(() {
        _errorBanner = isAr
            ? 'محاولات دخول فاشلة متكررة. حاول مجدداً بعد $rem ثانية.'
            : 'Too many failed attempts. Try again in ${rem}s.';
      });
      return;
    }
    setState(() {
      _submitting = true;
      _errorBanner = null;
    });
    final l10n = AppLocalizations.of(context);
    try {
      final userTrimmed = _usernameCtrl.text.trim();
      final pwdRaw = _passwordCtrl.text;
      await ref.read(appControllerProvider.notifier).login(
            username: userTrimmed,
            password: pwdRaw,
            rememberMe: _rememberMe,
          );
      _failedAttempts = 0;
      _lockoutUntilUtc = null;
      TextInput.finishAutofillContext(shouldSave: _rememberMe);
      _passwordCtrl.clear();
    } on ApiError catch (e) {
      if (!mounted) return;
      _failedAttempts++;
      _passwordCtrl.clear();
      if (_failedAttempts >= 5) {
        _lockoutUntilUtc = DateTime.now().toUtc().add(const Duration(seconds: 60));
        _failedAttempts = 0;
        setState(() {
          _errorBanner = isAr
              ? 'تم قفل الدخول لمدة 60 ثانية بسبب محاولات فاشلة متكررة.'
              : 'Sign-in locked for 60s due to repeated failed attempts.';
        });
      } else {
        setState(() => _errorBanner = e.localizedMessage(l10n));
      }
    } catch (_) {
      if (!mounted) return;
      _passwordCtrl.clear();
      setState(() => _errorBanner = l10n.errGeneric);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  Future<void> _unlockBiometric() async {
    final l10n = AppLocalizations.of(context);
    final isAr = Localizations.localeOf(context).languageCode == 'ar';
    if (kIsWeb) {
      if (!ref.read(appControllerProvider).hasPersistedSession) {
        setState(() => _errorBanner = isAr
            ? 'لقد سجّلت الخروج — يرجى تسجيل الدخول بكلمة المرور مرة واحدة لإعادة تفعيل الفتح السريع.'
            : 'You signed out — please sign in once with your password to re-enable Quick Unlock.');
        return;
      }
      // Web / iPhone Safari Quick PIN Unlock
      final pinCtrl = TextEditingController();
      final entered = await showDialog<String>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(isAr ? 'الفتح السريع (الرقم السري)' : 'Quick PIN Unlock'),
          content: TextField(
            controller: pinCtrl,
            keyboardType: TextInputType.number,
            obscureText: true,
            maxLength: 6,
            autofocus: true,
            onSubmitted: (val) => Navigator.of(ctx).pop(val.trim()),
            decoration: InputDecoration(
              labelText: isAr ? 'أدخل الرقم السري (PIN)' : 'Enter your PIN',
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: Text(isAr ? 'إلغاء' : 'Cancel'),
            ),
            ElevatedButton(
              onPressed: () => Navigator.of(ctx).pop(pinCtrl.text.trim()),
              child: Text(isAr ? 'فتح' : 'Unlock'),
            ),
          ],
        ),
      );
      if (entered == null || entered.isEmpty || !mounted) return;
      setState(() {
        _submitting = true;
        _errorBanner = null;
      });
      try {
        final ok = await ref
            .read(appControllerProvider.notifier)
            .loginWithQuickPin(entered);
        if (!ok && mounted) {
          setState(() => _errorBanner =
              isAr ? 'الرقم السري غير صحيح.' : 'Invalid PIN code.');
        }
      } on ApiError catch (e) {
        if (mounted) {
          setState(() => _errorBanner = e.localizedMessage(l10n));
        }
      } catch (_) {
        if (mounted) {
          setState(() => _errorBanner = isAr
              ? 'انتهت الجلسة المحفوظة. يرجى تسجيل الدخول باسم المستخدم وكلمة المرور.'
              : 'Saved session expired. Please sign in with username and password.');
        }
      } finally {
        if (mounted) setState(() => _submitting = false);
      }
      return;
    }

    setState(() {
      _submitting = true;
      _errorBanner = null;
    });
    try {
      final ok = await ref
          .read(appControllerProvider.notifier)
          .loginWithBiometrics(
            localizedReason: l10n.biometricReason,
          );
      if (!ok && mounted) {
        setState(() => _errorBanner = isAr
            ? 'لم تكتمل المصادقة بالبصمة أو انتهت الجلسة. يرجى تسجيل الدخول بكلمة المرور مرة واحدة.'
            : 'Biometric authentication did not complete or session expired. Please sign in once with your password.');
      }
    } on ApiError catch (e) {
      if (mounted) {
        setState(() => _errorBanner = e.localizedMessage(l10n));
      }
    } on PlatformException catch (e) {
      if (mounted) {
        setState(() => _errorBanner = isAr
            ? 'تعذر تشغيل البصمة / Face ID على هذا الجهاز (${e.code}).'
            : 'Biometric / Face ID unavailable on this device (${e.code}).');
      }
    } catch (_) {
      if (mounted) {
        setState(() => _errorBanner = l10n.errGeneric);
      }
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final appState = ref.watch(appControllerProvider);
    final isArabic = appState.locale.languageCode == 'ar';

    return Scaffold(
      appBar: AppBar(
        title: Row(
          children: [
            Container(
              padding: const EdgeInsets.all(4),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Image.asset(
                'assets/images/techno_logo.png',
                height: 28,
                fit: BoxFit.contain,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Text(
                    'TECHNO Electrical.Jo',
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800),
                  ),
                  Text(
                    l10n.appTitle,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 10.5,
                      color: AppColors.primaryCyan,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
        actions: [
          TextButton.icon(
            onPressed: () {
              final next = isArabic ? const Locale('en') : const Locale('ar');
              ref.read(appControllerProvider.notifier).setLocale(next);
            },
            icon: const Icon(Icons.language_rounded, size: 18),
            label: Text(isArabic ? l10n.english : l10n.arabic),
          ),
          IconButton(
            tooltip: l10n.serverSettings,
            onPressed: () => ServerUrlDialog.show(context),
            icon: const Icon(Icons.dns_rounded),
          ),
        ],
      ),
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(20),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(22),
                  child: Form(
                    key: _formKey,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          children: [
                            Container(
                              padding: const EdgeInsets.all(8),
                              decoration: BoxDecoration(
                                color: Colors.white,
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: Image.asset(
                                'assets/images/techno_logo.png',
                                height: 50,
                                fit: BoxFit.contain,
                              ),
                            ),
                            const SizedBox(width: 14),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  const Text(
                                    'TECHNO Electrical.Jo',
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontWeight: FontWeight.w800,
                                      color: AppColors.primaryCyan,
                                    ),
                                  ),
                                  Text(
                                    l10n.loginTitle,
                                    style: Theme.of(context)
                                        .textTheme
                                        .headlineSmall
                                        ?.copyWith(fontWeight: FontWeight.w800),
                                  ),
                                  Text(
                                    l10n.loginSubtitle,
                                    style:
                                        Theme.of(context).textTheme.bodySmall,
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 20),
                        if (_errorBanner != null) ...[
                          Container(
                            padding: const EdgeInsets.all(12),
                            decoration: BoxDecoration(
                              color:
                                  AppColors.statusError.withOpacity(0.15),
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(
                                color: AppColors.statusError
                                    .withOpacity(0.6),
                              ),
                            ),
                            child: Row(
                              children: [
                                const Icon(
                                  Icons.error_outline_rounded,
                                  color: AppColors.statusError,
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Text(
                                    _errorBanner!,
                                    style: const TextStyle(
                                      color: AppColors.statusError,
                                      fontWeight: FontWeight.w700,
                                      fontSize: 13,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(height: 16),
                        ],
                        AutofillGroup(
                          child: Column(
                            children: [
                              TextFormField(
                                key: const Key('login_username_field'),
                                controller: _usernameCtrl,
                                autofillHints: const [AutofillHints.username],
                                textInputAction: TextInputAction.next,
                                decoration: InputDecoration(
                                  labelText: l10n.usernameOrEmail,
                                  prefixIcon:
                                      const Icon(Icons.person_outline_rounded),
                                ),
                                validator: (v) =>
                                    (v == null || v.trim().isEmpty)
                                        ? l10n.usernameRequired
                                        : null,
                              ),
                              const SizedBox(height: 14),
                              TextFormField(
                                key: const Key('login_password_field'),
                                controller: _passwordCtrl,
                                autofillHints: const [AutofillHints.password],
                                obscureText: _obscurePassword,
                                onFieldSubmitted: (_) => _submit(),
                                decoration: InputDecoration(
                                  labelText: l10n.password,
                                  prefixIcon: const Icon(Icons.key_rounded),
                                  suffixIcon: IconButton(
                                    onPressed: () => setState(
                                      () =>
                                          _obscurePassword = !_obscurePassword,
                                    ),
                                    icon: Icon(
                                      _obscurePassword
                                          ? Icons.visibility_outlined
                                          : Icons.visibility_off_outlined,
                                    ),
                                  ),
                                ),
                                validator: (v) => (v == null || v.isEmpty)
                                    ? l10n.passwordRequired
                                    : null,
                              ),
                            ],
                          ),
                        ),
                        if (appState.deviceMac.isNotEmpty ||
                            appState.deviceId.isNotEmpty) ...[
                          const SizedBox(height: 12),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 10,
                            ),
                            decoration: BoxDecoration(
                              color: AppColors.primaryCyan.withOpacity(0.1),
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(
                                color: AppColors.primaryCyan.withOpacity(0.4),
                              ),
                            ),
                            child: Row(
                              children: [
                                const Icon(
                                  Icons.phonelink_lock_rounded,
                                  size: 20,
                                  color: AppColors.primaryCyan,
                                ),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        isArabic
                                            ? 'عنوان MAC الجهاز (قراءة تلقائية)'
                                            : 'Device MAC Address (Auto-Detected)',
                                        style: TextStyle(
                                          fontSize: 10.5,
                                          color: Theme.of(context)
                                              .textTheme
                                              .bodySmall
                                              ?.color,
                                        ),
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        appState.deviceMac.isNotEmpty
                                            ? appState.deviceMac
                                            : appState.deviceId,
                                        textDirection: TextDirection.ltr,
                                        style: const TextStyle(
                                          fontSize: 13.5,
                                          fontWeight: FontWeight.w800,
                                          letterSpacing: 0.8,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                IconButton(
                                  visualDensity: VisualDensity.compact,
                                  tooltip: isArabic
                                      ? 'نسخ عنوان MAC'
                                      : 'Copy MAC Address',
                                  icon:
                                      const Icon(Icons.copy_rounded, size: 18),
                                  onPressed: () {
                                    final valueToCopy =
                                        appState.deviceMac.isNotEmpty
                                            ? appState.deviceMac
                                            : appState.deviceId;
                                    Clipboard.setData(
                                      ClipboardData(text: valueToCopy),
                                    );
                                    ScaffoldMessenger.of(context).showSnackBar(
                                      SnackBar(
                                        content: Text(
                                          isArabic
                                              ? 'تم نسخ عنوان MAC ($valueToCopy) لإرساله لمدير النظام'
                                              : 'Device MAC ($valueToCopy) copied for admin registration',
                                        ),
                                      ),
                                    );
                                  },
                                ),
                              ],
                            ),
                          ),
                        ],
                        const SizedBox(height: 8),
                        Row(
                          children: [
                            Checkbox(
                              value: _rememberMe,
                              onChanged: (v) =>
                                  setState(() => _rememberMe = v ?? true),
                            ),
                            Expanded(
                              child: GestureDetector(
                                onTap: () =>
                                    setState(() => _rememberMe = !_rememberMe),
                                child: Text(
                                  l10n.rememberMe,
                                  style: const TextStyle(fontSize: 13),
                                ),
                              ),
                            ),
                            TextButton(
                              onPressed: () {
                                showDialog<void>(
                                  context: context,
                                  builder: (ctx) => AlertDialog(
                                    title: Text(l10n.forgotPasswordTitle),
                                    content: Text(l10n.forgotPasswordBody),
                                    actions: [
                                      TextButton(
                                        onPressed: () =>
                                            Navigator.of(ctx).pop(),
                                        child: Text(l10n.close),
                                      ),
                                    ],
                                  ),
                                );
                              },
                              child: Text(
                                l10n.forgotPassword,
                                style: const TextStyle(fontSize: 12.5),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 12),
                        ElevatedButton.icon(
                          key: const Key('login_submit_button'),
                          onPressed: _submitting ? null : _submit,
                          icon: _submitting
                              ? const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2.2,
                                  ),
                                )
                              : const Icon(Icons.login_rounded),
                          label: Text(l10n.signIn),
                        ),
                        if (appState.biometricEnabled) ...[
                          const SizedBox(height: 10),
                          OutlinedButton.icon(
                            key: const Key('quick_unlock_button'),
                            onPressed: _submitting ? null : _unlockBiometric,
                            style: OutlinedButton.styleFrom(
                              side: const BorderSide(
                                color: AppColors.primaryCyan,
                                width: 1.4,
                              ),
                              foregroundColor: AppColors.primaryCyan,
                            ),
                            icon: const Icon(Icons.fingerprint_rounded),
                            label: Text(
                              kIsWeb
                                  ? (isArabic
                                      ? 'الفتح السريع (الرقم السري / PIN)'
                                      : 'Quick Unlock (PIN)')
                                  : (isArabic
                                      ? 'الدخول بالبصمة / Face ID'
                                      : l10n.biometricSignIn),
                            ),
                          ),
                        ],
                        const SizedBox(height: 18),
                        const Divider(),
                        const SizedBox(height: 8),
                        Text(
                          isArabic
                              ? '🔒 الدخول عبر التطبيق مخصص للموظفين المعرّفين بأجهزتهم المسجّلة فقط.'
                              : '🔒 App sign-in is restricted to registered company employees with authorized devices only.',
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                        const SizedBox(height: 10),
                        InkWell(
                          onTap: () => ServerUrlDialog.show(context),
                          borderRadius: BorderRadius.circular(8),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 6),
                            child: Row(
                              children: [
                                const Icon(
                                  Icons.lan_outlined,
                                  size: 16,
                                  color: AppColors.primaryCyan,
                                ),
                                const SizedBox(width: 6),
                                Expanded(
                                  child: Text(
                                    '${l10n.serverUrl}: ${appState.serverHost}',
                                    style: const TextStyle(
                                      fontSize: 12,
                                      color: AppColors.primaryCyan,
                                    ),
                                  ),
                                ),
                                Text(
                                  'v${AppConfig.appVersion}',
                                  style: Theme.of(context)
                                      .textTheme
                                      .bodySmall
                                      ?.copyWith(fontSize: 11),
                                ),
                                const SizedBox(width: 6),
                                const Icon(Icons.edit_outlined, size: 15),
                              ],
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
