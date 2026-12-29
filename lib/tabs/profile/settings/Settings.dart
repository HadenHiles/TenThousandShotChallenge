import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:fluttertoast/fluttertoast.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:settings_ui/settings_ui.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:tenthousandshotchallenge/navigation/AppRoutePaths.dart';
import 'package:tenthousandshotchallenge/navigation/AppSectionNavigation.dart';
import 'package:tenthousandshotchallenge/models/Preferences.dart';
import 'package:tenthousandshotchallenge/models/firestore/UserProfile.dart';
import 'package:tenthousandshotchallenge/services/NetworkStatusService.dart';
import 'package:tenthousandshotchallenge/services/LocalNotificationService.dart';
import 'package:tenthousandshotchallenge/services/ResetDataService.dart';
import 'package:tenthousandshotchallenge/services/RevenueCat.dart';
import 'package:tenthousandshotchallenge/widgets/ConfirmResetDialog.dart';
import 'package:tenthousandshotchallenge/services/RevenueCatProvider.dart';
import 'package:tenthousandshotchallenge/services/authentication/auth.dart';
import 'package:tenthousandshotchallenge/services/firestore.dart';
import 'package:tenthousandshotchallenge/theme/PreferencesStateNotifier.dart';
import 'package:tenthousandshotchallenge/widgets/BasicTitle.dart';
import 'package:tenthousandshotchallenge/widgets/AccountSwitcherSheet.dart';
import 'package:tenthousandshotchallenge/services/AccountSwitcherService.dart';
import 'package:font_awesome_flutter/font_awesome_flutter.dart';
import 'package:url_launcher/url_launcher_string.dart';

class ProfileSettings extends StatefulWidget {
  const ProfileSettings({super.key});

  @override
  State<ProfileSettings> createState() => _ProfileSettingsState();
}

class _ProfileSettingsState extends State<ProfileSettings> with WidgetsBindingObserver {
  // State settings values
  bool _darkMode = false;
  String _friendNotificationMode = 'all'; // 'all' | 'selected' | 'off'
  bool _practiceReminders = false;
  bool _ownsTeam = false;
  bool _badgeReminders = false;
  int _badgeReminderDays = 7;
  bool _publicProfile = true;
  bool _refreshingShots = false;
  bool _shotsRefreshedOnce = false;
  bool _isResetting = false;

  // Local notification settings
  bool _localPracticeReminders = true;
  bool _streakNotifications = true;
  bool _activeSessionNotification = true;
  TimeOfDay _reminderTime = const TimeOfDay(hour: 17, minute: 0); // 5 PM default

  // Accuracy tracking default (pro only)
  String _accuracyDefault = 'ask'; // 'ask' | 'always' | 'never'

  // Simulated subscription level (replace with RevenueCat or your backend)
  String _subscriptionLevel = "free"; // Can be "Free", "Premium", or "Pro"
  CustomerInfoNotifier? _customerInfoNotifier; // cache notifier to avoid lookups after dispose

  User? get user => Provider.of<FirebaseAuth>(context, listen: false).currentUser;

  bool _notificationPermissionGranted(PermissionStatus status) => status.isGranted || status.isProvisional;

  Future<bool> _hasNotificationPermission() async {
    try {
      return _notificationPermissionGranted(await Permission.notification.status);
    } catch (_) {
      return false;
    }
  }

  Future<void> _disableAllNotificationSettings() async {
    final prefs = await SharedPreferences.getInstance();
    await Future.wait([
      prefs.setBool('local_practice_reminders', false),
      prefs.setBool('streak_notifications', false),
      prefs.setBool('active_session_notification', false),
    ]);

    try {
      await Future.wait([
        LocalNotificationService.cancelDailyReminder(),
        LocalNotificationService.cancelStreakAtRisk(),
        LocalNotificationService.cancelActiveSession(),
      ]);
    } catch (_) {}

    if (!mounted) return;

    final currentUser = user;
    if (currentUser != null) {
      try {
        await Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(currentUser.uid).update({
          'friend_notification_mode': 'off',
          'friend_notifications': false,
          'practice_reminders': false,
          'team_badge_reminders': false,
        });
      } catch (_) {}
    }

    if (mounted) {
      setState(() {
        _friendNotificationMode = 'off';
        _practiceReminders = false;
        _badgeReminders = false;
        _localPracticeReminders = false;
        _streakNotifications = false;
        _activeSessionNotification = false;
      });
    }
  }

  Future<bool> _ensureNotificationPermission() async {
    PermissionStatus status;
    try {
      status = await Permission.notification.status;
      if (_notificationPermissionGranted(status)) return true;

      status = await Permission.notification.request();
      if (_notificationPermissionGranted(status) && Platform.isIOS) {
        await LocalNotificationService.requestIOSPermissions();
      }
      status = await Permission.notification.status;
      if (_notificationPermissionGranted(status)) return true;
    } catch (_) {
      status = PermissionStatus.denied;
    }

    await _disableAllNotificationSettings();
    if (status.isPermanentlyDenied) {
      await openAppSettings();
      return false;
    }

    if (mounted) {
      final messenger = ScaffoldMessenger.of(context);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        SnackBar(
          content: const Text('Notification permission is off.'),
          duration: const Duration(seconds: 4),
          showCloseIcon: true,
          action: SnackBarAction(
            label: 'Settings',
            onPressed: () {
              messenger.hideCurrentSnackBar();
              openAppSettings();
            },
          ),
        ),
      );
    }
    return false;
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _loadSettings();
    _loadSubscriptionLevel();
    // Listen for RevenueCat entitlement changes
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _customerInfoNotifier = Provider.of<CustomerInfoNotifier?>(context, listen: false);
      _customerInfoNotifier?.addListener(_onCustomerInfoChanged);
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _hasNotificationPermission().then((granted) {
        if (!granted) _disableAllNotificationSettings();
      });
    }
  }

  void _onCustomerInfoChanged() {
    subscriptionLevel(context).then((level) {
      if (mounted) {
        setState(() {
          _subscriptionLevel = level;
        });
      }
    });
  }

  _loadSubscriptionLevel() async {
    subscriptionLevel(context).then((level) async {
      if (!mounted) return;
      setState(() {
        _subscriptionLevel = level;
      });
    }).catchError((error) {
      print("Error loading subscription level: $error");
    });
  }

  //Loading counter value on start
  _loadSettings() async {
    SharedPreferences prefs = await SharedPreferences.getInstance();
    final notificationsAllowed = await _hasNotificationPermission();

    if (!notificationsAllowed) {
      await _disableAllNotificationSettings();
    }

    if (!mounted) return;

    setState(() {
      _darkMode = (prefs.getBool('dark_mode') ?? false);
      _localPracticeReminders = notificationsAllowed && (prefs.getBool('local_practice_reminders') ?? true);
      _streakNotifications = notificationsAllowed && (prefs.getBool('streak_notifications') ?? true);
      _activeSessionNotification = notificationsAllowed && (prefs.getBool('active_session_notification') ?? true);
      final h = prefs.getInt('reminder_hour') ?? 17;
      final m = prefs.getInt('reminder_minute') ?? 0;
      _reminderTime = TimeOfDay(hour: h, minute: m);
      _accuracyDefault = prefs.getString('accuracy_default') ?? 'ask';
    });

    Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).get().then((snapshot) {
      UserProfile u = UserProfile.fromSnapshot(snapshot);
      setState(() {
        _publicProfile = u.public ?? false;
        // friend_notification_mode takes precedence; fall back to legacy friend_notifications bool
        final rawMode = snapshot.data()?['friend_notification_mode'] as String?;
        if (rawMode != null && ['all', 'selected', 'off'].contains(rawMode)) {
          _friendNotificationMode = notificationsAllowed ? rawMode : 'off';
        } else {
          // Migrate from legacy bool - default to 'all' so existing users keep receiving notifications.
          final legacyBool = snapshot.data()?['friend_notifications'] as bool?;
          _friendNotificationMode = notificationsAllowed && legacyBool != false ? 'all' : 'off';
          // Persist the migrated value so the function logic can use the new field immediately.
          Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).update({
            'friend_notification_mode': _friendNotificationMode,
          });
        }
        _practiceReminders = notificationsAllowed && (u.practiceReminders ?? false);
        _badgeReminders = notificationsAllowed && (snapshot.data()?['team_badge_reminders'] == true);
        final days = snapshot.data()?['team_badge_reminder_days'];
        if (days is num && days >= 1) _badgeReminderDays = days.toInt().clamp(1, 60);
      });
      Provider.of<FirebaseFirestore>(context, listen: false).collection('teams').where('owner_id', isEqualTo: user!.uid).limit(1).get().then((teams) {
        if (mounted) setState(() => _ownsTeam = teams.docs.isNotEmpty);
      }).catchError((_) {});
    }).catchError((_) {});
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    try {
      _customerInfoNotifier?.removeListener(_onCustomerInfoChanged);
    } catch (_) {}
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return StreamProvider<NetworkStatus>(
      create: (context) {
        return NetworkStatusService().networkStatusController.stream;
      },
      initialData: NetworkStatus.Online,
      child: Consumer<NetworkStatus>(
        builder: (context, networkStatus, _) {
          final isOffline = networkStatus == NetworkStatus.Offline;
          return Scaffold(
            backgroundColor: Theme.of(context).colorScheme.surface,
            body: NestedScrollView(
              headerSliverBuilder: (BuildContext context, bool innerBoxIsScrolled) {
                return [
                  SliverAppBar(
                    collapsedHeight: 65,
                    expandedHeight: 125,
                    backgroundColor: Theme.of(context).colorScheme.primary,
                    floating: true,
                    pinned: true,
                    leading: Container(
                      margin: const EdgeInsets.only(top: 10),
                      child: IconButton(
                        icon: Icon(
                          Icons.arrow_back,
                          color: Theme.of(context).colorScheme.onPrimary,
                          size: 28,
                        ),
                        onPressed: () {
                          goToAppSection(context, AppSection.me);
                        },
                      ),
                    ),
                    flexibleSpace: DecoratedBox(
                      decoration: BoxDecoration(
                        color: Theme.of(context).colorScheme.surface,
                      ),
                      child: FlexibleSpaceBar(
                        collapseMode: CollapseMode.parallax,
                        titlePadding: null,
                        centerTitle: false,
                        title: const BasicTitle(title: "Settings"),
                        background: Container(
                          color: Theme.of(context).scaffoldBackgroundColor,
                        ),
                      ),
                    ),
                    actions: const [],
                  ),
                ];
              },
              body: Stack(
                children: [
                  Padding(
                    padding: const EdgeInsets.only(bottom: 70), // Add enough space for the footer
                    child: SettingsList(
                      lightTheme: SettingsThemeData(
                        settingsListBackground: Theme.of(context).colorScheme.primaryContainer,
                      ),
                      darkTheme: SettingsThemeData(
                        settingsListBackground: Theme.of(context).colorScheme.primaryContainer,
                      ),
                      sections: [
                        // Subscription Section
                        SettingsSection(
                          title: Text(
                            'Subscription',
                            style: Theme.of(context).textTheme.titleLarge,
                          ),
                          tiles: [
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile(
                                          title: Text(
                                            'Subscription Level',
                                            style: Theme.of(context).textTheme.bodyLarge,
                                          ),
                                          description: Text(
                                            _subscriptionLevel.toUpperCase(),
                                            style: TextStyle(
                                              color: _subscriptionLevel == "pro" ? Theme.of(context).primaryColor : Colors.grey,
                                              fontWeight: FontWeight.bold,
                                              fontSize: 16,
                                            ),
                                          ),
                                          leading: Icon(
                                            Icons.workspace_premium,
                                            color: _subscriptionLevel == "pro" ? Theme.of(context).primaryColor : Colors.grey,
                                          ),
                                          onPressed: (BuildContext context) {
                                            // Show a dialog or navigate to a subscription management screen
                                            showDialog(
                                              context: context,
                                              builder: (context) => AlertDialog(
                                                title: const Text('Manage Subscription'),
                                                content: SizedBox(
                                                  height: 220,
                                                  child: Column(
                                                    mainAxisAlignment: MainAxisAlignment.start,
                                                    crossAxisAlignment: CrossAxisAlignment.start,
                                                    children: [
                                                      Container(
                                                        margin: const EdgeInsets.only(bottom: 12),
                                                        padding: const EdgeInsets.all(12),
                                                        decoration: BoxDecoration(
                                                          color: Theme.of(context).colorScheme.surface,
                                                          border: Border.all(
                                                            color: _subscriptionLevel == "pro" ? Theme.of(context).primaryColor : Colors.grey,
                                                            width: 2,
                                                          ),
                                                          borderRadius: BorderRadius.circular(12),
                                                        ),
                                                        child: Row(
                                                          children: [
                                                            Icon(
                                                              Icons.workspace_premium,
                                                              color: _subscriptionLevel == "pro" ? Theme.of(context).primaryColor : Colors.grey,
                                                              size: 28,
                                                            ),
                                                            const SizedBox(width: 10),
                                                            Column(
                                                              crossAxisAlignment: CrossAxisAlignment.start,
                                                              children: [
                                                                Text(
                                                                  _subscriptionLevel == "pro" ? "PRO PLAN" : "FREE PLAN",
                                                                  style: TextStyle(
                                                                    color: _subscriptionLevel == "pro" ? Theme.of(context).primaryColor : Colors.grey,
                                                                    fontWeight: FontWeight.bold,
                                                                    fontSize: 18,
                                                                  ),
                                                                ),
                                                                const SizedBox(height: 4),
                                                                if (_subscriptionLevel == "pro")
                                                                  Row(
                                                                    children: [
                                                                      Text("Renews: "),
                                                                      Text(
                                                                        (() {
                                                                          final notifier = Provider.of<CustomerInfoNotifier?>(context, listen: false);
                                                                          final dt = notifier?.latestExpirationDateTime;
                                                                          if (dt == null) return "N/A";
                                                                          final local = dt.toLocal();
                                                                          return "${local.year}-${local.month.toString().padLeft(2, '0')}-${local.day.toString().padLeft(2, '0')}";
                                                                        })(),
                                                                        style: TextStyle(
                                                                          color: Theme.of(context).colorScheme.onPrimary,
                                                                          fontSize: 13,
                                                                        ),
                                                                      ),
                                                                    ],
                                                                  ),
                                                                if (_subscriptionLevel != "pro")
                                                                  Text(
                                                                    "No renewal date",
                                                                    style: TextStyle(
                                                                      color: Theme.of(context).colorScheme.onPrimary,
                                                                      fontSize: 13,
                                                                    ),
                                                                  ),
                                                              ],
                                                            ),
                                                          ],
                                                        ),
                                                      ),
                                                      Text(
                                                        _subscriptionLevel != "pro" ? "Upgrade to Pro to unlock shot accuracy tracking, mini-challenges, and more!" : "You are currently on the PRO plan.",
                                                        style: TextStyle(
                                                          color: Theme.of(context).colorScheme.onPrimary,
                                                          fontSize: 16,
                                                        ),
                                                      ),
                                                      const SizedBox(height: 13),
                                                      SelectableText(
                                                        "ID: ${user?.uid ?? 'N/A'}",
                                                        style: TextStyle(
                                                          color: Theme.of(context).colorScheme.onPrimary,
                                                          fontSize: 11,
                                                        ),
                                                        textAlign: TextAlign.start,
                                                        cursorColor: Theme.of(context).primaryColor,
                                                        selectionColor: Theme.of(context).primaryColor.withValues(alpha: 0.6),
                                                      ),
                                                      SelectableText(
                                                        user?.email ?? 'N/A',
                                                        style: TextStyle(
                                                          color: Theme.of(context).colorScheme.onPrimary,
                                                          fontSize: 11,
                                                        ),
                                                        textAlign: TextAlign.start,
                                                        cursorColor: Theme.of(context).primaryColor,
                                                        selectionColor: Theme.of(context).primaryColor.withValues(alpha: 0.6),
                                                      )
                                                    ],
                                                  ),
                                                ),
                                                actions: [
                                                  TextButton(
                                                    onPressed: () => Navigator.of(context).pop(),
                                                    style: ButtonStyle(
                                                      foregroundColor: WidgetStateProperty.all(Theme.of(context).colorScheme.onPrimary),
                                                      backgroundColor: WidgetStateProperty.all(Theme.of(context).colorScheme.primary),
                                                    ),
                                                    child: const Text('Close'),
                                                  ),
                                                  if (_subscriptionLevel == "pro")
                                                    ElevatedButton(
                                                      onPressed: () async {
                                                        // Open the correct subscription management page
                                                        final platform = Theme.of(context).platform;
                                                        final url = platform == TargetPlatform.android ? 'https://support.google.com/googleplay/answer/7018481?hl=en&co=GENIE.Platform%3DAndroid' : 'https://support.apple.com/en-ca/118428';
                                                        if (await canLaunchUrlString(url)) {
                                                          await launchUrlString(url);
                                                        }
                                                      },
                                                      style: ButtonStyle(
                                                        backgroundColor: WidgetStateProperty.all(Theme.of(context).primaryColor),
                                                      ),
                                                      child: const Text('Cancel Subscription'),
                                                    ),
                                                  if (_subscriptionLevel != "pro")
                                                    ElevatedButton(
                                                      onPressed: () async {
                                                        Navigator.of(context).pop();
                                                        await presentPaywallIfNeeded(context);
                                                      },
                                                      style: ButtonStyle(
                                                        backgroundColor: WidgetStateProperty.all(Theme.of(context).primaryColor),
                                                      ),
                                                      child: const Text('Upgrade'),
                                                    ),
                                                ],
                                              ),
                                            );
                                          },
                                        )))),
                          ],
                        ),
                        SettingsSection(
                          title: Text(
                            'General',
                            style: Theme.of(context).textTheme.titleLarge,
                          ),
                          tiles: [
                            SettingsTile(
                              title: Text(
                                'How many pucks do you have?',
                                style: Theme.of(context).textTheme.bodyLarge,
                              ),
                              leading: Container(
                                margin: const EdgeInsets.only(left: 10),
                                child: Stack(
                                  clipBehavior: Clip.none,
                                  children: [
                                    FaIcon(
                                      FontAwesomeIcons.hockeyPuck,
                                      size: 14,
                                      color: Theme.of(context).colorScheme.onPrimary,
                                    ),
                                    // Top Left
                                    Positioned(
                                      left: -6,
                                      top: -6,
                                      child: FaIcon(
                                        FontAwesomeIcons.hockeyPuck,
                                        size: 8,
                                        color: Theme.of(context).colorScheme.onPrimary,
                                      ),
                                    ),
                                    // Bottom Left
                                    Positioned(
                                      left: -5,
                                      bottom: -5,
                                      child: FaIcon(
                                        FontAwesomeIcons.hockeyPuck,
                                        size: 6,
                                        color: Theme.of(context).colorScheme.onPrimary,
                                      ),
                                    ),
                                    // Top right
                                    Positioned(
                                      right: -4,
                                      top: -6,
                                      child: FaIcon(
                                        FontAwesomeIcons.hockeyPuck,
                                        size: 6,
                                        color: Theme.of(context).colorScheme.onPrimary,
                                      ),
                                    ),
                                    // Bottom right
                                    Positioned(
                                      right: -4,
                                      bottom: -8,
                                      child: FaIcon(
                                        FontAwesomeIcons.hockeyPuck,
                                        size: 8,
                                        color: Theme.of(context).colorScheme.onPrimary,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              onPressed: (BuildContext context) {
                                // Use push so that edit puck count screen is added on top of the stack and pop returns here.
                                context.push(AppRoutePaths.editPuckCount);
                              },
                            ),
                            SettingsTile.switchTile(
                              title: Text(
                                'Dark Mode',
                                style: Theme.of(context).textTheme.bodyLarge,
                              ),
                              leading: Icon(
                                Icons.brightness_2,
                                color: Theme.of(context).colorScheme.onPrimary,
                              ),
                              initialValue: _darkMode,
                              onToggle: (bool value) async {
                                SharedPreferences prefs = await SharedPreferences.getInstance();
                                setState(() {
                                  _darkMode = !_darkMode;
                                  prefs.setBool('dark_mode', _darkMode);
                                });

                                if (context.mounted) {
                                  Provider.of<PreferencesStateNotifier>(context, listen: false).updateSettings(
                                    Preferences(
                                      value,
                                      prefs.getInt('puck_count'),
                                      prefs.getBool('friend_notifications'),
                                      DateTime(DateTime.now().year, DateTime.now().month, DateTime.now().day + 100),
                                      prefs.getString('fcm_token'),
                                    ),
                                  );
                                }
                              },
                            ),
                            if (_subscriptionLevel == 'pro')
                              SettingsTile(
                                title: Text(
                                  'Accuracy Tracking Default',
                                  style: Theme.of(context).textTheme.bodyLarge,
                                ),
                                description: Text(
                                  _accuracyDefault == 'always'
                                      ? 'Always track accuracy'
                                      : _accuracyDefault == 'never'
                                          ? 'Never track accuracy'
                                          : 'Ask at the start of each session',
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                                leading: Icon(
                                  Icons.track_changes,
                                  color: Theme.of(context).colorScheme.onPrimary,
                                ),
                                onPressed: (ctx) async {
                                  final String? picked = await showDialog<String>(
                                    context: ctx,
                                    builder: (dialogCtx) {
                                      String current = _accuracyDefault;
                                      return StatefulBuilder(
                                        builder: (dialogCtx, setDialogState) {
                                          return AlertDialog(
                                            title: const Text('Accuracy Tracking Default'),
                                            content: Column(
                                              mainAxisSize: MainAxisSize.min,
                                              children: [
                                                RadioListTile<String>(
                                                  title: Text(
                                                    'Ask every time',
                                                    style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface),
                                                  ),
                                                  subtitle: Text(
                                                    'You\'ll be asked at the start of each session',
                                                    style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface.withValues(alpha: 0.6)),
                                                  ),
                                                  value: 'ask',
                                                  groupValue: current,
                                                  activeColor: Theme.of(dialogCtx).primaryColor,
                                                  onChanged: (v) => setDialogState(() => current = v!),
                                                ),
                                                RadioListTile<String>(
                                                  title: Text(
                                                    'Always track accuracy',
                                                    style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface),
                                                  ),
                                                  value: 'always',
                                                  groupValue: current,
                                                  activeColor: Theme.of(dialogCtx).primaryColor,
                                                  onChanged: (v) => setDialogState(() => current = v!),
                                                ),
                                                RadioListTile<String>(
                                                  title: Text(
                                                    'Never track accuracy',
                                                    style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface),
                                                  ),
                                                  value: 'never',
                                                  groupValue: current,
                                                  activeColor: Theme.of(dialogCtx).primaryColor,
                                                  onChanged: (v) => setDialogState(() => current = v!),
                                                ),
                                              ],
                                            ),
                                            actions: [
                                              TextButton(
                                                onPressed: () => Navigator.of(dialogCtx).pop(),
                                                style: TextButton.styleFrom(
                                                  foregroundColor: Theme.of(dialogCtx).colorScheme.onSurface,
                                                ),
                                                child: const Text('Cancel'),
                                              ),
                                              ElevatedButton(
                                                onPressed: () => Navigator.of(dialogCtx).pop(current),
                                                style: ElevatedButton.styleFrom(
                                                  backgroundColor: Theme.of(dialogCtx).primaryColor,
                                                  foregroundColor: Colors.white,
                                                ),
                                                child: const Text('Save'),
                                              ),
                                            ],
                                          );
                                        },
                                      );
                                    },
                                  );
                                  if (picked != null && picked != _accuracyDefault) {
                                    final prefs = await SharedPreferences.getInstance();
                                    await prefs.setString('accuracy_default', picked);
                                    if (mounted) setState(() => _accuracyDefault = picked);
                                  }
                                },
                              ),
                          ],
                        ),
                        SettingsSection(
                          title: Text('Notifications', style: Theme.of(context).textTheme.titleLarge),
                          tiles: [
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile(
                                          title: Text(
                                            'Friend Session Notifications',
                                            style: Theme.of(context).textTheme.bodyLarge,
                                          ),
                                          description: Text(
                                            _friendNotificationMode == 'all'
                                                ? 'Notify for all friends'
                                                : _friendNotificationMode == 'selected'
                                                    ? 'Notify for selected friends'
                                                    : 'Off',
                                            style: Theme.of(context).textTheme.bodySmall,
                                          ),
                                          leading: Icon(
                                            Icons.notifications_active_rounded,
                                            color: Theme.of(context).colorScheme.onPrimary,
                                          ),
                                          onPressed: (ctx) async {
                                            String? picked = await showDialog<String>(
                                              context: ctx,
                                              builder: (dialogCtx) {
                                                String current = _friendNotificationMode;
                                                return StatefulBuilder(
                                                  builder: (dialogCtx, setDialogState) {
                                                    return AlertDialog(
                                                      title: const Text('Friend Session Notifications'),
                                                      content: Column(
                                                        mainAxisSize: MainAxisSize.min,
                                                        children: [
                                                          RadioListTile<String>(
                                                            title: Text(
                                                              'Notify for all friends',
                                                              style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface),
                                                            ),
                                                            value: 'all',
                                                            groupValue: current,
                                                            activeColor: Theme.of(dialogCtx).primaryColor,
                                                            onChanged: (v) => setDialogState(() => current = v!),
                                                          ),
                                                          RadioListTile<String>(
                                                            title: Text(
                                                              'Notify for selected friends',
                                                              style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface),
                                                            ),
                                                            subtitle: Text(
                                                              'Subscribe per-friend on their profile',
                                                              style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface.withValues(alpha: 0.6)),
                                                            ),
                                                            value: 'selected',
                                                            groupValue: current,
                                                            activeColor: Theme.of(dialogCtx).primaryColor,
                                                            onChanged: (v) => setDialogState(() => current = v!),
                                                          ),
                                                          RadioListTile<String>(
                                                            title: Text(
                                                              'Off',
                                                              style: TextStyle(color: Theme.of(dialogCtx).colorScheme.onSurface),
                                                            ),
                                                            value: 'off',
                                                            groupValue: current,
                                                            activeColor: Theme.of(dialogCtx).primaryColor,
                                                            onChanged: (v) => setDialogState(() => current = v!),
                                                          ),
                                                        ],
                                                      ),
                                                      actions: [
                                                        TextButton(
                                                          onPressed: () => Navigator.of(dialogCtx).pop(),
                                                          style: TextButton.styleFrom(
                                                            foregroundColor: Theme.of(dialogCtx).colorScheme.onSurface,
                                                          ),
                                                          child: const Text('Cancel'),
                                                        ),
                                                        ElevatedButton(
                                                          onPressed: () => Navigator.of(dialogCtx).pop(current),
                                                          style: ElevatedButton.styleFrom(
                                                            backgroundColor: Theme.of(dialogCtx).primaryColor,
                                                            foregroundColor: Colors.white,
                                                          ),
                                                          child: const Text('Save'),
                                                        ),
                                                      ],
                                                    );
                                                  },
                                                );
                                              },
                                            );
                                            if (picked != null && picked != _friendNotificationMode) {
                                              if (picked != 'off' && !await _ensureNotificationPermission()) return;
                                              await Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).update({
                                                'friend_notification_mode': picked,
                                                'friend_notifications': picked != 'off',
                                              });
                                              if (mounted) {
                                                setState(() {
                                                  _friendNotificationMode = picked;
                                                });
                                              }
                                            }
                                          },
                                        )))),
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile.switchTile(
                                          title: Text(
                                            'Practice Reminders',
                                            style: Theme.of(context).textTheme.bodyLarge,
                                          ),
                                          description: Text(
                                            'Get a push notification when you haven\'t practised in 2 days',
                                            style: Theme.of(context).textTheme.bodySmall,
                                          ),
                                          leading: Icon(
                                            Icons.alarm,
                                            color: Theme.of(context).colorScheme.onPrimary,
                                          ),
                                          initialValue: _practiceReminders,
                                          onToggle: (bool value) async {
                                            if (value && !await _ensureNotificationPermission()) return;
                                            await Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).update({'practice_reminders': value});
                                            if (mounted) setState(() => _practiceReminders = value);
                                          },
                                        )))),
                            SettingsTile.switchTile(
                              title: Text('Daily Practice Reminder', style: Theme.of(context).textTheme.bodyLarge),
                              description: Text(
                                'Remind me to log shots every day at my chosen time',
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                              leading: Icon(Icons.alarm_rounded, color: Theme.of(context).colorScheme.onPrimary),
                              initialValue: _localPracticeReminders,
                              onToggle: (bool value) async {
                                if (value && !await _ensureNotificationPermission()) return;
                                final prefs = await SharedPreferences.getInstance();
                                await prefs.setBool('local_practice_reminders', value);
                                if (mounted) setState(() => _localPracticeReminders = value);
                                if (value) {
                                  await LocalNotificationService.scheduleDailyReminder(
                                    hour: _reminderTime.hour,
                                    minute: _reminderTime.minute,
                                  );
                                } else {
                                  await LocalNotificationService.cancelDailyReminder();
                                }
                              },
                            ),
                            if (_localPracticeReminders)
                              SettingsTile(
                                title: Text('Reminder Time', style: Theme.of(context).textTheme.bodyLarge),
                                description: Text(
                                  _reminderTime.format(context),
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                                leading: Icon(Icons.schedule_rounded, color: Theme.of(context).colorScheme.onPrimary),
                                onPressed: (ctx) async {
                                  final picked = await showTimePicker(
                                    context: ctx,
                                    initialTime: _reminderTime,
                                    builder: (context, child) => Theme(
                                      data: Theme.of(context).copyWith(
                                        textButtonTheme: TextButtonThemeData(
                                          style: TextButton.styleFrom(
                                            foregroundColor: Theme.of(context).colorScheme.onSurface,
                                          ),
                                        ),
                                      ),
                                      child: child!,
                                    ),
                                  );
                                  if (picked != null) {
                                    if (!await _ensureNotificationPermission()) return;
                                    final prefs = await SharedPreferences.getInstance();
                                    await prefs.setInt('reminder_hour', picked.hour);
                                    await prefs.setInt('reminder_minute', picked.minute);
                                    if (mounted) setState(() => _reminderTime = picked);
                                    await LocalNotificationService.scheduleDailyReminder(
                                      hour: picked.hour,
                                      minute: picked.minute,
                                    );
                                  }
                                },
                              ),
                            if (_ownsTeam)
                              SettingsTile.switchTile(
                                title: Text('Team Badge Reminders', style: Theme.of(context).textTheme.bodyLarge),
                                description: Text(
                                  'Remind me if I haven\'t awarded a team badge in $_badgeReminderDays ${_badgeReminderDays == 1 ? 'day' : 'days'}',
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                                leading: Icon(Icons.military_tech_rounded, color: Theme.of(context).colorScheme.onPrimary),
                                initialValue: _badgeReminders,
                                onToggle: (bool value) async {
                                  if (value && !await _ensureNotificationPermission()) return;
                                  await Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).update({
                                    'team_badge_reminders': value,
                                    'team_badge_reminder_days': _badgeReminderDays,
                                  });
                                  if (mounted) setState(() => _badgeReminders = value);
                                },
                              ),
                            if (_ownsTeam && _badgeReminders)
                              SettingsTile.navigation(
                                title: Text('Badge Reminder Window', style: Theme.of(context).textTheme.bodyLarge),
                                description: Text('$_badgeReminderDays ${_badgeReminderDays == 1 ? 'day' : 'days'}', style: Theme.of(context).textTheme.bodySmall),
                                leading: Icon(Icons.date_range_rounded, color: Theme.of(context).colorScheme.onPrimary),
                                onPressed: (ctx) async {
                                  final picked = await showDialog<int>(
                                    context: ctx,
                                    builder: (dctx) => SimpleDialog(
                                      title: const Text('Remind me after'),
                                      children: [
                                        for (final d in const [1, 2, 3, 5, 7, 14, 30])
                                          SimpleDialogOption(
                                            onPressed: () => Navigator.pop(dctx, d),
                                            child: Text('$d ${d == 1 ? 'day' : 'days'} without an award'),
                                          ),
                                      ],
                                    ),
                                  );
                                  if (picked == null) return;
                                  await Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).update({'team_badge_reminder_days': picked});
                                  if (mounted) setState(() => _badgeReminderDays = picked);
                                },
                              ),
                            SettingsTile.switchTile(
                              title: Text('Streak Alerts', style: Theme.of(context).textTheme.bodyLarge),
                              description: Text(
                                'Alert at 6 PM if you haven\'t practiced and have a streak going',
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                              leading: Icon(Icons.local_fire_department_rounded, color: Colors.orange),
                              initialValue: _streakNotifications,
                              onToggle: (bool value) async {
                                if (value && !await _ensureNotificationPermission()) return;
                                final prefs = await SharedPreferences.getInstance();
                                await prefs.setBool('streak_notifications', value);
                                if (mounted) setState(() => _streakNotifications = value);
                                if (!value) await LocalNotificationService.cancelStreakAtRisk();
                              },
                            ),
                            SettingsTile.switchTile(
                              title: Text('Active Session Notification', style: Theme.of(context).textTheme.bodyLarge),
                              description: Text(
                                'Show a persistent notification with shot count and duration while a session is running',
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                              leading: Icon(Icons.sports_hockey_rounded, color: Theme.of(context).colorScheme.onPrimary),
                              initialValue: _activeSessionNotification,
                              onToggle: (bool value) async {
                                if (value && !await _ensureNotificationPermission()) return;
                                final prefs = await SharedPreferences.getInstance();
                                await prefs.setBool('active_session_notification', value);
                                if (mounted) setState(() => _activeSessionNotification = value);
                                if (!value) await LocalNotificationService.cancelActiveSession();
                              },
                            ),
                          ],
                        ),
                        // ── Reset ────────────────────────────────────────────
                        SettingsSection(
                          title: Text('Reset', style: Theme.of(context).textTheme.titleLarge),
                          tiles: [
                            // Recalculate (non-destructive) - listed first so it
                            // stands apart visually from the destructive options below.
                            CustomSettingsTile(
                              child: Opacity(
                                opacity: isOffline ? 0.4 : 1.0,
                                child: IgnorePointer(
                                  ignoring: isOffline,
                                  child: SettingsTile(
                                    title: Text(
                                      'Recalculate Shot Totals',
                                      style: Theme.of(context).textTheme.bodyLarge,
                                    ),
                                    description: Text(
                                      'Use this if your shot count looks out of sync',
                                      style: Theme.of(context).textTheme.bodySmall,
                                    ),
                                    leading: _refreshingShots
                                        ? SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              color: Theme.of(context).primaryColor,
                                            ),
                                          )
                                        : Icon(
                                            Icons.refresh_rounded,
                                            color: Theme.of(context).colorScheme.onPrimary,
                                          ),
                                    onPressed: (context) async {
                                      if (_shotsRefreshedOnce) {
                                        setState(() {
                                          _refreshingShots = true;
                                        });
                                        Future.delayed(const Duration(milliseconds: 800)).then(
                                          (value) => setState(() {
                                            _refreshingShots = false;
                                          }),
                                        );
                                      } else {
                                        setState(() {
                                          _refreshingShots = true;
                                        });
                                        await recalculateIterationTotals(
                                          Provider.of<FirebaseAuth>(context, listen: false),
                                          Provider.of<FirebaseFirestore>(context, listen: false),
                                        ).then((_) {
                                          Future.delayed(const Duration(milliseconds: 200)).then(
                                            (value) {
                                              setState(() {
                                                _refreshingShots = false;
                                                _shotsRefreshedOnce = true;
                                              });
                                              Fluttertoast.showToast(
                                                msg: 'Finished recalculating shot totals',
                                                toastLength: Toast.LENGTH_SHORT,
                                                gravity: ToastGravity.BOTTOM,
                                                timeInSecForIosWeb: 1,
                                                backgroundColor: Theme.of(context).cardTheme.color,
                                                textColor: Theme.of(context).colorScheme.onPrimary,
                                                fontSize: 16.0,
                                              );
                                            },
                                          );
                                        });
                                      }
                                    },
                                  ),
                                ),
                              ),
                            ),
                            CustomSettingsTile(
                              child: Opacity(
                                opacity: isOffline ? 0.4 : 1.0,
                                child: IgnorePointer(
                                  ignoring: isOffline || _isResetting,
                                  child: SettingsTile(
                                    title: Text(
                                      'Restart Current Challenge',
                                      style: Theme.of(context).textTheme.bodyLarge,
                                    ),
                                    description: Text(
                                      'Delete all sessions from your current challenge and reset the shot count back to 0. Challenger Road sessions are kept.',
                                      style: Theme.of(context).textTheme.bodySmall,
                                    ),
                                    leading: _isResetting
                                        ? SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              color: Theme.of(context).primaryColor,
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : const Icon(Icons.restart_alt_rounded, color: Colors.orange),
                                    onPressed: (ctx) async {
                                      final confirmed = await showConfirmResetDialog(
                                        context: ctx,
                                        title: 'Restart Current Challenge',
                                        description: 'All of your shooting sessions in the current challenge will be permanently deleted and your shot count will reset to 0.\n\nChallenger Road sessions will be kept but will not count toward the new total.\n\nThis cannot be undone.',
                                        confirmPhrase: 'RESTART',
                                        actionLabel: 'Restart',
                                        actionColor: Colors.orange,
                                      );
                                      if (confirmed != true || !mounted) return;
                                      setState(() => _isResetting = true);
                                      try {
                                        await ResetDataService(
                                          Provider.of<FirebaseFirestore>(context, listen: false),
                                          Provider.of<FirebaseAuth>(context, listen: false),
                                        ).restartCurrentChallenge();
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'Challenge restarted',
                                            toastLength: Toast.LENGTH_SHORT,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } catch (_) {
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'Something went wrong. Please try again.',
                                            toastLength: Toast.LENGTH_LONG,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } finally {
                                        if (mounted) setState(() => _isResetting = false);
                                      }
                                    },
                                  ),
                                ),
                              ),
                            ),
                            CustomSettingsTile(
                              child: Opacity(
                                opacity: isOffline ? 0.4 : 1.0,
                                child: IgnorePointer(
                                  ignoring: isOffline || _isResetting,
                                  child: SettingsTile(
                                    title: Text(
                                      'Reset All Trophies',
                                      style: Theme.of(context).textTheme.bodyLarge,
                                    ),
                                    description: Text(
                                      'Clears all earned trophies and resets trophy tracking. Your shooting sessions are kept.',
                                      style: Theme.of(context).textTheme.bodySmall,
                                    ),
                                    leading: _isResetting
                                        ? SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              color: Theme.of(context).primaryColor,
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : const Icon(Icons.emoji_events_rounded, color: Colors.orange),
                                    onPressed: (ctx) async {
                                      final confirmed = await showConfirmResetDialog(
                                        context: ctx,
                                        title: 'Reset All Trophies',
                                        description: 'All of your earned trophies - including Challenger Road badges - will be permanently cleared. Trophy tracking counters will reset.\n\nYour shooting sessions and challenge history are not affected.\n\nThis cannot be undone.',
                                        confirmPhrase: 'RESET TROPHIES',
                                        actionLabel: 'Reset Trophies',
                                        actionColor: Colors.orange,
                                      );
                                      if (confirmed != true || !mounted) return;
                                      setState(() => _isResetting = true);
                                      try {
                                        await ResetDataService(
                                          Provider.of<FirebaseFirestore>(context, listen: false),
                                          Provider.of<FirebaseAuth>(context, listen: false),
                                        ).resetAllTrophies();
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'All trophies reset',
                                            toastLength: Toast.LENGTH_SHORT,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } catch (_) {
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'Something went wrong. Please try again.',
                                            toastLength: Toast.LENGTH_LONG,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } finally {
                                        if (mounted) setState(() => _isResetting = false);
                                      }
                                    },
                                  ),
                                ),
                              ),
                            ),
                            CustomSettingsTile(
                              child: Opacity(
                                opacity: isOffline ? 0.4 : 1.0,
                                child: IgnorePointer(
                                  ignoring: isOffline || _isResetting,
                                  child: SettingsTile(
                                    title: Text(
                                      'Erase Challenger Road',
                                      style: Theme.of(context).textTheme.bodyLarge,
                                    ),
                                    description: Text(
                                      'Deletes all Challenger Road attempts, sessions, badges, and challenge history. Your regular shot history is kept.',
                                      style: Theme.of(context).textTheme.bodySmall,
                                    ),
                                    leading: _isResetting
                                        ? SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              color: Theme.of(context).primaryColor,
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : const Icon(Icons.route_rounded, color: Colors.red),
                                    onPressed: (ctx) async {
                                      final confirmed = await showConfirmResetDialog(
                                        context: ctx,
                                        title: 'Erase Challenger Road',
                                        description: 'All of your Challenger Road attempts, sessions, badges, and challenge history will be permanently deleted.\n\nYour regular shooting sessions and challenge progress are not affected.\n\nThis cannot be undone.',
                                        confirmPhrase: 'ERASE CHALLENGER ROAD',
                                        actionLabel: 'Erase',
                                        actionColor: Colors.red,
                                      );
                                      if (confirmed != true || !mounted) return;
                                      setState(() => _isResetting = true);
                                      try {
                                        await ResetDataService(
                                          Provider.of<FirebaseFirestore>(context, listen: false),
                                          Provider.of<FirebaseAuth>(context, listen: false),
                                        ).eraseAllChallengerRoad();
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'Challenger Road data erased',
                                            toastLength: Toast.LENGTH_SHORT,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } catch (_) {
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'Something went wrong. Please try again.',
                                            toastLength: Toast.LENGTH_LONG,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } finally {
                                        if (mounted) setState(() => _isResetting = false);
                                      }
                                    },
                                  ),
                                ),
                              ),
                            ),
                            CustomSettingsTile(
                              child: Opacity(
                                opacity: isOffline ? 0.4 : 1.0,
                                child: IgnorePointer(
                                  ignoring: isOffline || _isResetting,
                                  child: SettingsTile(
                                    title: Text(
                                      'Erase All Shooting Data',
                                      style: TextStyle(
                                        color: Colors.red,
                                        fontSize: Theme.of(context).textTheme.bodyLarge!.fontSize,
                                      ),
                                    ),
                                    description: Text(
                                      'Complete clean slate - deletes every session, all trophies, and all Challenger Road data.',
                                      style: Theme.of(context).textTheme.bodySmall,
                                    ),
                                    leading: _isResetting
                                        ? SizedBox(
                                            width: 20,
                                            height: 20,
                                            child: CircularProgressIndicator(
                                              color: Colors.red,
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : const Icon(Icons.delete_forever_rounded, color: Colors.red),
                                    onPressed: (ctx) async {
                                      final confirmed = await showConfirmResetDialog(
                                        context: ctx,
                                        title: 'Erase All Shooting Data',
                                        description: 'This is a complete clean slate.\n\nEvery shooting session, season, trophy, Challenger Road attempt, and challenge history will be permanently deleted.\n\nThis cannot be undone.',
                                        confirmPhrase: 'ERASE ALL',
                                        actionLabel: 'Erase Everything',
                                        actionColor: Colors.red,
                                      );
                                      if (confirmed != true || !mounted) return;
                                      setState(() => _isResetting = true);
                                      try {
                                        await ResetDataService(
                                          Provider.of<FirebaseFirestore>(context, listen: false),
                                          Provider.of<FirebaseAuth>(context, listen: false),
                                        ).eraseAllShootingData();
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'All shooting data erased',
                                            toastLength: Toast.LENGTH_SHORT,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } catch (_) {
                                        if (mounted) {
                                          Fluttertoast.showToast(
                                            msg: 'Something went wrong. Please try again.',
                                            toastLength: Toast.LENGTH_LONG,
                                            gravity: ToastGravity.BOTTOM,
                                            backgroundColor: Theme.of(context).cardTheme.color,
                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                            fontSize: 16.0,
                                          );
                                        }
                                      } finally {
                                        if (mounted) setState(() => _isResetting = false);
                                      }
                                    },
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                        SettingsSection(
                          title: Text('Feedback & Requests', style: Theme.of(context).textTheme.titleLarge),
                          tiles: [
                            SettingsTile(
                              title: Text(
                                'Report a Bug or Request Something',
                                style: Theme.of(context).textTheme.bodyLarge,
                              ),
                              description: Text(
                                'Submit an idea, feature request, or content request on Next Shift.',
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                              leading: Icon(
                                Icons.feedback_outlined,
                                color: Theme.of(context).colorScheme.onPrimary,
                              ),
                              trailing: Icon(
                                Icons.open_in_new,
                                color: Theme.of(context).colorScheme.onPrimary,
                              ),
                              onPressed: (BuildContext context) async {
                                const link = 'https://nextshift.howtohockey.com';
                                if (await canLaunchUrlString(link)) {
                                  await launchUrlString(link, mode: LaunchMode.externalApplication);
                                }
                              },
                            ),
                          ],
                        ),
                        SettingsSection(
                          title: Text('Account', style: Theme.of(context).textTheme.titleLarge),
                          tiles: [
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile.switchTile(
                                          title: Text(
                                            'Public',
                                            style: Theme.of(context).textTheme.bodyLarge,
                                          ),
                                          leading: Icon(
                                            Icons.privacy_tip_rounded,
                                            color: Theme.of(context).colorScheme.onPrimary,
                                          ),
                                          initialValue: _publicProfile,
                                          onToggle: (bool value) async {
                                            Provider.of<FirebaseFirestore>(context, listen: false).collection('users').doc(user!.uid).update({'public': !_publicProfile}).then((_) {
                                              setState(() {
                                                _publicProfile = !_publicProfile;
                                              });
                                            });
                                          },
                                        )))),
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile(
                                          title: Text(
                                            'Switch Account',
                                            style: Theme.of(context).textTheme.bodyLarge,
                                          ),
                                          description: Text(
                                            'Quickly switch between saved accounts. You can also double tap or long press the Me tab at any time.',
                                            style: Theme.of(context).textTheme.bodySmall,
                                          ),
                                          leading: Icon(
                                            Icons.swap_horiz_rounded,
                                            color: Theme.of(context).colorScheme.onPrimary,
                                          ),
                                          onPressed: (ctx) => showAccountSwitcherSheet(ctx),
                                        )))),
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile(
                                          title: Text(
                                            'Edit Profile',
                                            style: Theme.of(context).textTheme.bodyLarge,
                                          ),
                                          leading: Icon(
                                            Icons.person,
                                            color: Theme.of(context).colorScheme.onPrimary,
                                          ),
                                          onPressed: (BuildContext context) {
                                            // Use absolute path matching router.dart definition
                                            context.push(AppRoutePaths.editProfile);
                                          },
                                        )))),
                            CustomSettingsTile(
                                child: Opacity(
                                    opacity: isOffline ? 0.4 : 1.0,
                                    child: IgnorePointer(
                                        ignoring: isOffline,
                                        child: SettingsTile(
                                          title: Row(
                                            children: [
                                              Text(
                                                'Delete Account',
                                                style: Theme.of(context).textTheme.bodyLarge,
                                              ),
                                              Padding(
                                                padding: const EdgeInsets.only(left: 5),
                                                child: RotatedBox(
                                                  quarterTurns: 2,
                                                  child: Icon(
                                                    Icons.info_outlined,
                                                    color: Theme.of(context).colorScheme.onPrimary,
                                                  ),
                                                ),
                                              ),
                                            ],
                                          ),
                                          leading: const Icon(
                                            Icons.delete,
                                            color: Colors.red,
                                          ),
                                          onPressed: (BuildContext context) {
                                            showDialog(
                                              context: context,
                                              builder: (_) {
                                                return AlertDialog(
                                                  title: const Text(
                                                    "Are you absolutely sure you want to delete your account?",
                                                    style: TextStyle(
                                                      fontFamily: 'NovecentoSans',
                                                      fontSize: 24,
                                                    ),
                                                  ),
                                                  content: Column(
                                                    mainAxisSize: MainAxisSize.min,
                                                    mainAxisAlignment: MainAxisAlignment.start,
                                                    crossAxisAlignment: CrossAxisAlignment.start,
                                                    children: [
                                                      Text(
                                                        "All of your data will be lost, and there is no undoing this action. The app will close upon continuing with deletion.",
                                                        style: TextStyle(
                                                          color: Theme.of(context).colorScheme.onPrimary,
                                                        ),
                                                      ),
                                                    ],
                                                  ),
                                                  backgroundColor: Theme.of(context).colorScheme.primary,
                                                  actions: [
                                                    TextButton(
                                                      onPressed: () => Navigator.of(context).pop(false),
                                                      child: Text(
                                                        "Cancel".toUpperCase(),
                                                        style: TextStyle(
                                                          fontFamily: 'NovecentoSans',
                                                          color: Theme.of(context).colorScheme.onPrimary,
                                                        ),
                                                      ),
                                                    ),
                                                    TextButton(
                                                      onPressed: () {
                                                        final user = FirebaseAuth.instance.currentUser!;
                                                        user.delete().then((_) async {
                                                          // Server data is cleaned up by the cleanupDeletedAccount function.
                                                          await AccountSwitcherService.removeAccount(user.uid);
                                                          if (!context.mounted) return;
                                                          context.pop();
                                                          context.push(AppRoutePaths.login);

                                                          SystemChannels.platform.invokeMethod('SystemNavigator.pop');
                                                        }).onError((FirebaseAuthException error, stackTrace) {
                                                          String msg = error.code == "requires-recent-login" ? "This action requires a recent login, please logout and try again." : "Error deleting account, please email admin@howtohockey.com";
                                                          Fluttertoast.showToast(
                                                            msg: msg,
                                                            toastLength: Toast.LENGTH_LONG,
                                                            gravity: ToastGravity.BOTTOM,
                                                            timeInSecForIosWeb: 1,
                                                            backgroundColor: Theme.of(context).cardTheme.color,
                                                            textColor: Theme.of(context).colorScheme.onPrimary,
                                                            fontSize: 16.0,
                                                          );
                                                        });
                                                      },
                                                      child: Text(
                                                        "Delete Account".toUpperCase(),
                                                        style: TextStyle(fontFamily: 'NovecentoSans', color: Theme.of(context).primaryColor),
                                                      ),
                                                    ),
                                                  ],
                                                );
                                              },
                                            );
                                          },
                                        )))),
                            SettingsTile(
                              title: Text(
                                'Logout',
                                style: TextStyle(
                                  color: Colors.red,
                                  fontSize: Theme.of(context).textTheme.bodyLarge!.fontSize,
                                ),
                              ),
                              leading: const Icon(
                                Icons.logout,
                                color: Colors.red,
                              ),
                              onPressed: (BuildContext context) async {
                                await signOut();
                                // No manual navigation: GoRouter redirect will send unauthenticated user to /login
                              },
                            ),
                            SettingsTile(title: SizedBox.shrink()),
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (isOffline)
                    Positioned(
                      top: 0,
                      left: 0,
                      right: 0,
                      child: Container(
                        color: Colors.orange.shade800,
                        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
                        child: const Row(
                          children: [
                            Icon(Icons.wifi_off_rounded, color: Colors.white, size: 15),
                            SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                'Offline – some settings require an internet connection.',
                                style: TextStyle(
                                  color: Colors.white,
                                  fontSize: 12,
                                  fontFamily: 'NovecentoSans',
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  Positioned(
                    bottom: 0,
                    child: Container(
                      padding: const EdgeInsets.only(top: 0, bottom: 5),
                      decoration: BoxDecoration(
                        boxShadow: [
                          BoxShadow(
                            color: Colors.black.withValues(alpha: 0.3), //color of shadow
                            spreadRadius: 2, //spread radius
                            blurRadius: 10, // blur radius
                            offset: const Offset(0, 0), // changes position of shadow
                            //first paramerter of offset is left-right
                            //second parameter is top to down
                          ),
                        ],
                        color: Theme.of(context).colorScheme.primaryContainer,
                      ),
                      width: MediaQuery.of(context).size.width,
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            crossAxisAlignment: CrossAxisAlignment.center,
                            children: [
                              FaIcon(
                                FontAwesomeIcons.github,
                                color: Theme.of(context).colorScheme.onPrimary,
                                size: 16,
                              ),
                              TextButton(
                                style: ButtonStyle(
                                  padding: WidgetStateProperty.all(const EdgeInsets.symmetric(vertical: 0, horizontal: 10)),
                                  backgroundColor: WidgetStateProperty.all(Colors.transparent),
                                ),
                                onPressed: () async {
                                  String link = "https://github.com/HadenHiles";
                                  await canLaunchUrlString(link).then((can) {
                                    launchUrlString(link).catchError((err) {
                                      print(err);
                                      return false;
                                    });
                                  });
                                },
                                child: Text(
                                  "Developed by Haden Hiles".toLowerCase(),
                                  style: TextStyle(
                                    color: Theme.of(context).colorScheme.onPrimary,
                                    fontSize: 16,
                                    fontFamily: "NovecentoSans",
                                  ),
                                ),
                              ),
                            ],
                          ),
                          Container(
                            margin: const EdgeInsets.all(0),
                            height: 35,
                            child: Row(
                              mainAxisAlignment: MainAxisAlignment.center,
                              crossAxisAlignment: CrossAxisAlignment.center,
                              children: [
                                FaIcon(
                                  FontAwesomeIcons.copyright,
                                  color: Theme.of(context).colorScheme.onPrimary,
                                  size: 10,
                                ),
                                TextButton(
                                  style: ButtonStyle(
                                    padding: WidgetStateProperty.all(const EdgeInsets.only(bottom: 2, left: 5)),
                                    backgroundColor: WidgetStateProperty.all(Colors.transparent),
                                  ),
                                  onPressed: () async {
                                    String link = "https://howtohockey.com";
                                    await canLaunchUrlString(link).then((can) {
                                      launchUrlString(link).catchError((err) {
                                        print(err);
                                        return false;
                                      });
                                    });
                                  },
                                  child: Text(
                                    "How To Hockey Inc.".toLowerCase(),
                                    style: TextStyle(
                                      color: Theme.of(context).colorScheme.onPrimary,
                                      fontSize: 14,
                                      fontFamily: "NovecentoSans",
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
