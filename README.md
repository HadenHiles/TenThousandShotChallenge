# 10,000 Shot Challenge

A Flutter app for hockey players to participate in the How To Hockey 10,000 Shot Challenge. Some key features include:

- Timed Shooting Sessions
- Session History
- All time shot totals
- 10,000 shot breakdwon (progress) bar (current iteration)
- Google + Email sign up/sign in
- App preferences/settings

## Account deletion follow-up (required)

- Automate full account deletion when a user selects **Me > Settings > Account > Delete Account**. The current action only calls Firebase Auth `currentUser.delete()`; it does not clean up Firestore or team memberships.
- Use a trusted backend cleanup flow (for example, a Firebase Auth deletion trigger) so cleanup runs even if the app closes, goes offline, or the user deletes their account outside the app. Make it retryable/idempotent, and surface failures for investigation; do not treat a successful Auth deletion as proof that cleanup completed.
- Remove the user from every team's `players` list, including legacy `team_id` and `team_ids` references, so they disappear from team leaderboards rather than remaining as "Deleted User." Handle owned teams explicitly without silently deleting other members' teams: transfer ownership to another member when appropriate, or follow a documented disbanding policy for owner-only teams; do not leave an orphaned owner.
- Delete the user's profile and personal data, including all shooting data/history: iterations, sessions, individual shots, and Challenger Road attempts, progress, sessions, and history. Recursively delete user-owned subcollections (achievements, trophies, stats, notifications, and other user data); deleting a Firestore parent document alone does not delete its children.
- Remove the user from other users' friends/teammates lists, not just their own list. Clean up both directions of pending invites and friend notification subscriptions, as well as notifications or badge awards that reference the deleted user; preserve unrelated data belonging to other users.
- Add emulator-backed tests for in-app deletion, cleanup after an interrupted/closed app, retrying a partial cleanup, multiple/legacy team memberships, owned teams, reciprocal friends/invites/subscriptions, and nested shooting history. Verify the user is absent from team leaderboards and other users' friend lists, and that unrelated data is preserved.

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
