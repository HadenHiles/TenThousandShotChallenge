# 10,000 Shot Challenge

A Flutter app for hockey players to participate in the How To Hockey 10,000 Shot Challenge. Some key features include:

- Timed Shooting Sessions
- Session History
- All time shot totals
- 10,000 shot breakdwon (progress) bar (current iteration)
- Google + Email sign up/sign in
- App preferences/settings

## Account deletion

Deleting an account (**Me > Settings > Account > Delete Account**, or from the Firebase console) triggers the `cleanupDeletedAccount` Cloud Function, which retries until it succeeds. Failures appear in its logs.

It deletes the user's profile, shooting history and Storage files, and removes them from teams, friend lists, invites, subscriptions, notifications and badge awards. An owned team passes to another member; an owner-only team is disbanded.

Not covered: RevenueCat's own customer record (delete it in the RevenueCat dashboard), and Analytics/Crashlytics data.

Deploy with `firebase deploy --only firestore:indexes,functions:cleanupDeletedAccount,functions:sessionDeleted`. Test with `cd functions && npm run test:emulator`.

## Feature Requests

To report any bugs or request new features, submit an [issue](https://github.com/HadenHiles/TenThousandShotChallenge/issues).

## Pull Requests

Pull requests are welcomed as long as all features are either a) optional or b) useful to the majority of app users.

### Getting Started With Flutter

This project was built using the default flutter template.

Here are a few resources to get you started if this is your first Flutter project:

- [Lab: Write your first Flutter app](https://flutter.dev/docs/get-started/codelab)
- [Cookbook: Useful Flutter samples](https://flutter.dev/docs/cookbook)

For help getting started with Flutter, view our
[online documentation](https://flutter.dev/docs), which offers tutorials,
samples, guidance on mobile development, and a full API reference.
