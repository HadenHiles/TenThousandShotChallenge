import * as admin from "firebase-admin";
import { onRequest, onCall, HttpsError } from "firebase-functions/v2/https";
import { onDocumentCreated, onDocumentUpdated, onDocumentDeleted, onDocumentWritten } from "firebase-functions/v2/firestore";
import { onObjectFinalized } from "firebase-functions/v2/storage";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions";
import * as functionsV1 from "firebase-functions/v1";
import { cleanupDeletedUser } from "./accountDeletion";
import { defineSecret } from "firebase-functions/params";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { initializeApp, applicationDefault, getApps } from "firebase-admin/app";
import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ffmpegStatic = require("ffmpeg-static") as string;
const execFileAsync = promisify(execFile);

/**
 * Send an FCM message using the Firebase Admin SDK.
 * Uses the Cloud Function's default service account credentials automatically -
 * no separate service-account.json file is required.
 *
 * @param {object} fcmMessage Object with a top-level "message" key matching the
 *   FCM HTTP v1 message structure (token, notification, android, apns, …).
 */
async function sendFcmMessage(fcmMessage: any): Promise<void> {
    const messagePayload = fcmMessage.message;
    const response = await admin.messaging().send(messagePayload);
    logger.log('FCM message sent successfully, messageId:', response);
}

if (getApps().length === 0) {
    initializeApp({ credential: applicationDefault(), storageBucket: 'ten-thousand-puck-challenge.appspot.com' });
}
const db = getFirestore();

// Auth deletion triggers only exist in the v1 API. failurePolicy retries until
// the (idempotent) cleanup succeeds; failures show up in the function's logs.
export const cleanupDeletedAccount = functionsV1
    .runWith({ failurePolicy: true, timeoutSeconds: 540, memory: "512MB" })
    .auth.user()
    .onDelete(async (user) => {
        try {
            await cleanupDeletedUser(db, admin.storage().bucket(), user.uid);
            logger.log(`Account cleanup finished for ${user.uid}`);
        } catch (err) {
            logger.error(`Account cleanup failed for ${user.uid}, will retry:`, err);
            throw err;
        }
    });

async function reconcileIterationTotals(
    userId: string,
    iterationId: string,
    sessionsSnap: FirebaseFirestore.QuerySnapshot,
    eventTime: Timestamp,
): Promise<void> {
    const totals = {
        total: 0,
        total_wrist: 0,
        total_snap: 0,
        total_slap: 0,
        total_backhand: 0,
        total_duration: 0,
    };

    for (const sessionDoc of sessionsSnap.docs) {
        const session = sessionDoc.data();
        for (const field of Object.keys(totals) as Array<keyof typeof totals>) {
            const sessionField = field === 'total_duration' ? 'duration' : field;
            const value = session[sessionField] ?? 0;
            if (!Number.isSafeInteger(value) || value < 0) {
                logger.error(`Skipping iteration reconciliation because ${sessionDoc.ref.path}.${sessionField} is invalid.`);
                return;
            }
            totals[field] += value;
        }
    }

    const iterationRef = db.collection(`iterations/${userId}/iterations`).doc(iterationId);
    await db.runTransaction(async (transaction) => {
        const iterationSnap = await transaction.get(iterationRef);
        if (!iterationSnap.exists) return;

        const lastEventTime = iterationSnap.get('totals_reconciled_event_time');
        if (lastEventTime instanceof Timestamp && lastEventTime.toMillis() > eventTime.toMillis()) return;

        transaction.update(iterationRef, {
            ...totals,
            totals_reconciled_event_time: eventTime,
            updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
    });
}

// Secure admin key via Firebase Secrets Manager.
// 1. Set with: firebase functions:secrets:set ADMIN_KEY
// 2. Deployed functions that list it in their 'secrets' array can access via ADMIN_KEY_SECRET.value()
const ADMIN_KEY_SECRET = defineSecret('ADMIN_KEY');
function constantTimeEquals(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let result = 0;
    for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return result === 0;
}
function requireAdminKey(req: any, res: any): boolean {
    const configured = ADMIN_KEY_SECRET.value() || process.env.ADMIN_KEY;
    if (!configured) {
        res.status(500).send('Server misconfigured: ADMIN_KEY not set');
        return false;
    }
    const provided = req.header('x-admin-key') || '';
    if (!provided || !constantTimeEquals(provided, configured)) {
        res.status(401).send('Unauthorized');
        return false;
    }
    return true;
}

/**
 * Mirrors the RevenueCat Firestore extension's `entitlements` map into the
 * `is_pro` / `subscription_level` fields. Clients cannot write any of these
 * (see firestore.rules), so they reflect server-verified subscription state.
 */
export const syncProStatus = onDocumentWritten({ document: "users/{userId}" }, async (event) => {
    const after = event.data?.after;
    if (!after?.exists) return;

    const data = after.data() || {};
    const entitlements = data.entitlements && typeof data.entitlements === 'object' ? data.entitlements : {};
    const now = new Date();
    const isPro = Object.values(entitlements).some((ent: any) => {
        if (!ent || typeof ent !== 'object') return false;
        if (ent.expires_date == null) return true; // lifetime/non-expiring
        const expires = new Date(ent.expires_date);
        return !isNaN(expires.getTime()) && expires > now;
    });
    const level = isPro ? 'pro' : 'free';

    if (data.is_pro === isPro && data.subscription_level === level) return;
    await after.ref.update({ is_pro: isPro, subscription_level: level });
});

// Keep ids and the free flag in sync with teamBadges in lib/models/TeamBadge.dart.
const TEAM_BADGES: { [id: string]: { free: boolean; title: string } } = {
    hardest_worker: { free: true, title: 'Hardest Worker' },
    great_teammate: { free: false, title: 'Great Teammate' },
    never_gave_up: { free: false, title: 'Never Gave Up' },
    leadership: { free: false, title: 'Leadership' },
    great_attitude: { free: false, title: 'Great Attitude' },
};
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Lets a team's coach (owner) award, or take back, a character badge for one
 * player. Each badge can go to one player per day (a deterministic id enforces it). Only Pro coaches can give non-free badges.
 */
export const awardTeamBadge = onCall(async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'Sign in to award badges.');

    const { teamId, playerId, badgeId, day, remove } = req.data || {};
    if (![teamId, playerId, badgeId].every((v) => typeof v === 'string' && SAFE_ID.test(v))) {
        throw new HttpsError('invalid-argument', 'Invalid team, player or badge.');
    }
    const badge = TEAM_BADGES[badgeId];
    if (!badge) throw new HttpsError('invalid-argument', 'Unknown badge.');
    // The app sends the coach's local date, so allow a day of timezone slack.
    const dayMs = typeof day === 'string' && DAY_PATTERN.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    if (isNaN(dayMs) || Math.abs(dayMs - Date.now()) > 2 * 24 * 60 * 60 * 1000) {
        throw new HttpsError('invalid-argument', 'Invalid day.');
    }

    const teamSnap = await db.collection('teams').doc(teamId).get();
    const team = teamSnap.data();
    if (!teamSnap.exists || !team) throw new HttpsError('not-found', 'Team not found.');
    if (team.owner_id !== uid) throw new HttpsError('permission-denied', 'Only the team coach can award badges.');
    if (playerId === uid) throw new HttpsError('failed-precondition', 'Coaches cannot award badges to themselves.');
    if (!Array.isArray(team.players) || !team.players.includes(playerId)) {
        throw new HttpsError('failed-precondition', 'That player is not on this team.');
    }

    // One slot per team, badge and day: giving it to another player the same
    // day moves it, and it stays with that player until it is given elsewhere.
    const awardRef = db.collection('team_badge_awards').doc(`${teamId}_${badgeId}_${day}`);
    if (remove === true) {
        const existing = await awardRef.get();
        if (existing.exists && existing.data()?.player_id === playerId) await awardRef.delete();
        return { success: true };
    }

    if (!badge.free) {
        const coachSnap = await db.collection('users').doc(uid).get();
        if (coachSnap.data()?.is_pro !== true) {
            throw new HttpsError('permission-denied', 'This badge needs a Pro subscription.');
        }
    }

    const alreadyAwarded = (await awardRef.get()).data()?.player_id === playerId;
    await awardRef.set({
        team_id: teamId,
        player_id: playerId,
        badge_id: badgeId,
        day,
        awarded_by: uid,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Tapping the same player again must not notify them twice.
    if (!alreadyAwarded) {
        try {
            await notifyBadgeAwarded({ coachId: uid, playerId, badgeId, badgeTitle: badge.title, teamName: team.name ?? 'your team' });
        } catch (err) {
            logger.error('Error notifying player of team badge:', err);
        }
    }
    return { success: true };
});

async function notifyBadgeAwarded(args: { coachId: string; playerId: string; badgeId: string; badgeTitle: string; teamName: string }): Promise<void> {
    const [coachSnap, playerSnap] = await Promise.all([
        db.collection('users').doc(args.coachId).get(),
        db.collection('users').doc(args.playerId).get(),
    ]);
    if (!playerSnap.exists) return;
    const coachName = getNotifName(coachSnap.data());
    const message = `${coachName} awarded you the ${args.badgeTitle} badge on ${args.teamName}!`;

    await db.collection('users').doc(args.playerId).collection('notifications').add({
        type: 'team_badge_awarded',
        from_uid: args.coachId,
        from_name: coachName,
        shots: 0,
        badge_id: args.badgeId,
        badge_name: args.badgeTitle,
        team_name: args.teamName,
        message,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
        read: false,
    });

    const fcmToken: string | null = playerSnap.data()?.fcm_token ?? null;
    if (!fcmToken) return;
    await sendFcmMessage({
        message: {
            token: fcmToken,
            notification: { title: '🏅 You earned a badge!', body: message },
            data: { type: 'team_badge_awarded' },
            android: { priority: 'normal' },
            apns: { payload: { aps: { sound: 'default' } } },
        },
    });
}

// ── Coach badge reminders ──────────────────────────────────────────────────────
// Runs daily. Reminds opted-in coaches who still own a team with players but
// have not awarded any badge within their chosen window. Teams are read at send
// time, so deleted teams never trigger a reminder.
const DEFAULT_BADGE_REMINDER_DAYS = 7;
const MAX_BADGE_REMINDER_DAYS = 60;

export const sendCoachBadgeReminders = onSchedule(
    { schedule: '0 17 * * *', timeZone: 'America/New_York', timeoutSeconds: 300 },
    async (_event) => {
        const usersSnap = await db.collection('users').where('team_badge_reminders', '==', true).get();
        logger.info(`Coach badge reminders: checking ${usersSnap.size} opted-in users`);

        await Promise.allSettled(usersSnap.docs.map(async (userDoc) => {
            const data = userDoc.data();
            const token: string | undefined = data['fcm_token'];
            if (!token) return;

            const rawDays = Number(data['team_badge_reminder_days']);
            const windowDays = Number.isFinite(rawDays) && rawDays >= 1
                ? Math.min(Math.floor(rawDays), MAX_BADGE_REMINDER_DAYS)
                : DEFAULT_BADGE_REMINDER_DAYS;
            const windowMs = windowDays * 24 * 60 * 60 * 1000;
            const cutoff = Timestamp.fromMillis(Date.now() - windowMs);

            // One reminder per window, so a quiet coach is not nagged every day.
            const lastReminder: Timestamp | undefined = data['last_team_badge_reminder'];
            if (lastReminder && lastReminder.toMillis() >= cutoff.toMillis()) return;

            const teamsSnap = await db.collection('teams').where('owner_id', '==', userDoc.id).get();
            const activeTeams = teamsSnap.docs.filter((t) => Array.isArray(t.data().players) && t.data().players.some((p: string) => p !== userDoc.id));
            if (activeTeams.length === 0) return;

            for (const team of teamsSnap.docs) {
                const recent = await db.collection('team_badge_awards')
                    .where('team_id', '==', team.id)
                    .where('created_at', '>=', cutoff)
                    .limit(1)
                    .get();
                if (!recent.empty) return;
            }

            try {
                await admin.messaging().send({
                    token,
                    notification: {
                        title: 'Reward your team 🏅',
                        body: `You haven't awarded a team badge in ${windowDays} ${windowDays === 1 ? 'day' : 'days'}. Recognize a great teammate today!`,
                    },
                    data: { type: 'team_badge_reminder' },
                    apns: { payload: { aps: { sound: 'default' } } },
                    android: { priority: 'normal' },
                });
                await userDoc.ref.update({ last_team_badge_reminder: Timestamp.now() });
            } catch (err: any) {
                logger.warn(`Failed to send badge reminder to ${userDoc.id}: ${err?.message ?? err}`);
            }
        }));
    }
);

/**
 * Returns the preferred display name for notifications.
 * Uses the user's `nickname` field if set; otherwise falls back to the first
 * word of `display_name` (e.g. "Haden Hiles #9" → "Haden").
 */
function getNotifName(userDoc: any): string {
    const nickname: string | undefined = userDoc?.nickname;
    if (nickname && nickname.trim() !== '') {
        return nickname.trim();
    }
    const displayName: string = userDoc?.display_name ?? '';
    return displayName.split(' ')[0] || 'Someone';
}

export const inviteSent = onDocumentCreated({ document: "invites/{userId}/invites/{teammateId}" }, async (event) => {
    const context = event;
    let user;
    let teammate;
    let teammateName;
    let fcmToken: string | null;

    // Retrieve the user who will be receiving the notification
    await db.collection("users").doc(context.params.userId).get().then(async (doc) => {
        user = doc.data();
        fcmToken = user != undefined ? user.fcm_token : null;
        let data = {
            "message": {
                "token": fcmToken,
                "notification": {
                    "body": "Someone has sent you a teammate invite.",
                    "title": "Teammate challenge!",
                }
            },
        };

        if (fcmToken != null) {
            // Retrieve the teammate who sent the invite
            await db.collection("users").doc(context.params.teammateId).get().then(async (tDoc) => {
                // Get the teammates name
                teammate = tDoc.data();
                teammateName = getNotifName(teammate);
                data.message.notification.body = `${teammateName} has sent you an invite.`;

                logger.log("Sending notification with data: " + JSON.stringify(data));

                await sendFcmMessage(data);

                // Write in-app notification for the recipient.
                try {
                    await db.collection('users').doc(context.params.userId).collection('notifications').add({
                        type: 'invite_received',
                        from_uid: context.params.teammateId,
                        from_name: teammateName,
                        shots: 0,
                        message: `${teammateName} sent you a teammate invite.`,
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        read: false,
                    });
                } catch (notifErr) {
                    logger.error('Error writing invite_received notification:', notifErr);
                }
            }).catch((err) => {
                logger.log("Error fetching firestore users (teammate) collection: " + err);
            });
        } else {
            logger.log("fcm_token not found");
        }
    }).catch((err) => {
        logger.log("Error fetching firestore users collection: " + err);
        return null;
    });
});

export const inviteAccepted = onDocumentCreated({ document: "teammates/{userId}/teammates/{teammateId}" }, async (event) => {
    // The mirrored write (adding the acceptee to the inviter's teammates) carries
    // this sentinel field so we can skip the duplicate notification.
    if (event.data?.data()?._skip_invite_notification === true) return null;

    const context = event;
    let user;
    let teammate;
    let teammateName;
    let fcmToken: string | null;

    // Retrieve the user who will be receiving the notification
    return await db.collection("users").doc(context.params.teammateId).get().then(async (doc) => {
        user = doc.data();
        fcmToken = user != undefined ? user.fcm_token : null;
        let data = {
            "message": {
                "token": fcmToken,
                "notification": {
                    "body": "Someone has accepted your teammate invite.",
                    "title": "Teammate challenge accepted!",
                }
            },
        };

        if (fcmToken != null) {
            // Retrieve the teammate who accepted the invite
            await db.collection("users").doc(context.params.userId).get().then(async (tDoc) => {
                // Get the teammates name
                teammate = tDoc.data();
                teammateName = getNotifName(teammate);
                data.message.notification.body = `You and ${teammateName} are now friends!`;

                logger.log("Sending notification with data: " + JSON.stringify(data));

                await sendFcmMessage(data);

                // Write in-app notification for the original inviter.
                try {
                    await db.collection('users').doc(context.params.teammateId).collection('notifications').add({
                        type: 'invite_accepted',
                        from_uid: context.params.userId,
                        from_name: teammateName,
                        shots: 0,
                        message: `You and ${teammateName} are now friends!`,
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        read: false,
                    });
                } catch (notifErr) {
                    logger.error('Error writing invite_accepted notification:', notifErr);
                }
            }).catch((err) => {
                logger.log("Error fetching firestore users (teammate) collection: " + err);
            });
        } else {
            logger.log("fcm_token not found");
        }
    }).catch((err) => {
        logger.log("Error fetching firestore users collection: " + err);
        return null;
    });
});

// Update the iteration timestamp for caching purposes any time a new session is created
// Send teammates(friends) a notification to inspire some friendly competition
export const sessionCreated = onDocumentCreated({ document: "iterations/{userId}/iterations/{iterationId}/sessions/{sessionId}" }, async (event) => {
    const context = event;
    // Update the according iteration timestamp (updated_at)
    await db.collection(`iterations/${context.params.userId}/iterations`).doc(context.params.iterationId).update({ 'updated_at': new Date(Date.now()) });

    // Clear the practice-reminder cooldown so the user can receive a fresh
    // reminder the next time they go 2+ days without practising.
    try {
        await db.collection('users').doc(context.params.userId).update({
            last_practice_reminder: admin.firestore.FieldValue.delete(),
        });
    } catch (_) {
        // Non-fatal - don't block session processing if this update fails.
    }

    // --- Recalculate and write summary stats to /users/{userId}/stats/weekly ---
    try {
        const weekStart = getWeekStartEST();
        const sessionsSnap = await db.collection(`iterations/${context.params.userId}/iterations/${context.params.iterationId}/sessions`).orderBy('date', 'desc').get();
        await reconcileIterationTotals(
            context.params.userId,
            context.params.iterationId,
            sessionsSnap,
            event.data!.createTime,
        );
        let recentSessions = [];
        let seasonTotalShots = 0;
        let seasonTotalShotsWithAccuracy = 0;
        let seasonTargetsHit = 0;
        let shotTypes = ['wrist', 'snap', 'slap', 'backhand'];
        let seasonShotTypeTotals = { wrist: 0, snap: 0, slap: 0, backhand: 0 };
        let seasonTargetsHitType = { wrist: 0, snap: 0, slap: 0, backhand: 0 };
        let seasonAccuracyType = { wrist: 0.0, snap: 0.0, slap: 0.0, backhand: 0.0 };

        for (const sessionDoc of sessionsSnap.docs) {
            const s = sessionDoc.data();
            // Only include sessions from the current week (on or after weekStart)
            let sessionDate = s.date;
            let jsDate = null;
            if (sessionDate && sessionDate.toDate) jsDate = sessionDate.toDate();
            else if (sessionDate instanceof Date) jsDate = sessionDate;
            if (jsDate && jsDate >= weekStart) {
                // Normalize duration to minutes if available
                let durationMinutes: number | null = null;
                if (typeof s.duration === 'number') {
                    durationMinutes = s.duration;
                } else if (typeof s.duration_seconds === 'number') {
                    durationMinutes = s.duration_seconds / 60.0;
                } else if (typeof s.duration_ms === 'number') {
                    durationMinutes = s.duration_ms / 60000.0;
                } else if (s.start_time && s.end_time) {
                    const start = s.start_time.toDate ? s.start_time.toDate() : (s.start_time instanceof Date ? s.start_time : null);
                    const end = s.end_time.toDate ? s.end_time.toDate() : (s.end_time instanceof Date ? s.end_time : null);
                    if (start && end) {
                        durationMinutes = (end.getTime() - start.getTime()) / 60000.0;
                    }
                }
                recentSessions.push({
                    date: s.date,
                    duration: durationMinutes,
                    shots: {
                        wrist: s.total_wrist || 0,
                        snap: s.total_snap || 0,
                        slap: s.total_slap || 0,
                        backhand: s.total_backhand || 0
                    },
                    targets_hit: {
                        wrist: s.wrist_targets_hit || 0,
                        snap: s.snap_targets_hit || 0,
                        slap: s.slap_targets_hit || 0,
                        backhand: s.backhand_targets_hit || 0
                    }
                });
            }
            seasonTotalShots += typeof s.total === 'number' ? s.total : 0;
            seasonShotTypeTotals.wrist += typeof s.total_wrist === 'number' ? s.total_wrist : 0;
            seasonShotTypeTotals.snap += typeof s.total_snap === 'number' ? s.total_snap : 0;
            seasonShotTypeTotals.slap += typeof s.total_slap === 'number' ? s.total_slap : 0;
            seasonShotTypeTotals.backhand += typeof s.total_backhand === 'number' ? s.total_backhand : 0;

            // Only include sessions with any targets_hit for accuracy stats
            const hasAccuracy = (s.wrist_targets_hit || 0) > 0 || (s.snap_targets_hit || 0) > 0 || (s.slap_targets_hit || 0) > 0 || (s.backhand_targets_hit || 0) > 0;
            if (hasAccuracy) {
                seasonTotalShotsWithAccuracy += typeof s.total === 'number' ? s.total : 0;
                seasonTargetsHitType.wrist += typeof s.wrist_targets_hit === 'number' ? s.wrist_targets_hit : 0;
                seasonTargetsHitType.snap += typeof s.snap_targets_hit === 'number' ? s.snap_targets_hit : 0;
                seasonTargetsHitType.slap += typeof s.slap_targets_hit === 'number' ? s.slap_targets_hit : 0;
                seasonTargetsHitType.backhand += typeof s.backhand_targets_hit === 'number' ? s.backhand_targets_hit : 0;
            }
        }

        seasonTargetsHit = Object.values(seasonTargetsHitType).reduce((a, b) => a + b, 0);
        // Calculate accuracy per shot type (only for sessions with accuracy)
        for (const type of shotTypes) {
            let shots = 0;
            let hits = seasonTargetsHitType[type as keyof typeof seasonTargetsHitType];
            for (const sessionDoc of sessionsSnap.docs) {
                const s = sessionDoc.data();
                const hasAccuracy = (s.wrist_targets_hit || 0) > 0 || (s.snap_targets_hit || 0) > 0 || (s.slap_targets_hit || 0) > 0 || (s.backhand_targets_hit || 0) > 0;
                if (hasAccuracy) {
                    if (type === 'wrist') shots += typeof s.total_wrist === 'number' ? s.total_wrist : 0;
                    if (type === 'snap') shots += typeof s.total_snap === 'number' ? s.total_snap : 0;
                    if (type === 'slap') shots += typeof s.total_slap === 'number' ? s.total_slap : 0;
                    if (type === 'backhand') shots += typeof s.total_backhand === 'number' ? s.total_backhand : 0;
                }
            }
            seasonAccuracyType[type as keyof typeof seasonAccuracyType] = shots > 0 ? (hits / shots) * 100.0 : 0.0;
        }
        const seasonAccuracy = seasonTotalShotsWithAccuracy > 0 ? (seasonTargetsHit / seasonTotalShotsWithAccuracy) * 100.0 : 0.0;

        // Write summary stats to /users/{userId}/stats/weekly
        const statsRef = db.collection('users').doc(context.params.userId).collection('stats').doc('weekly');
        await statsRef.set({
            week_start: getWeekStartEST(),
            total_sessions: sessionsSnap.docs.length,
            total_shots: seasonShotTypeTotals,
            targets_hit: seasonTargetsHitType,
            accuracy: seasonAccuracyType,
            season_total_shots: seasonTotalShots,
            season_total_shots_with_accuracy: seasonTotalShotsWithAccuracy,
            season_targets_hit: seasonTargetsHit,
            season_accuracy: seasonAccuracy,
            sessions: recentSessions
        });
    } catch (e) {
        logger.error('Error updating weekly stats after session creation:', e);
    }

    // Call achievement logic after stats/weekly is updated
    let createdSession: any = null;
    try {
        createdSession = (await db.collection(`iterations/${context.params.userId}/iterations/${context.params.iterationId}/sessions`).doc(context.params.sessionId).get()).data();
    } catch (err) {
        logger.error('Error loading session for achievement update:', err);
    }
    if (createdSession) {
        try {
            await updateAchievementsAfterSessionChange(context.params.userId, createdSession);
        } catch (err) {
            logger.error('Error updating achievements after session creation:', err);
        }
    }

    // Send friends notifications
    let user: any;
    let session: any;
    let teammates: any[];

    // Retrieve the user who will be receiving the notification
    await db.collection("users").doc(context.params.userId).get().then(async (doc) => {
        user = doc.data();

        await db.collection(`iterations/${context.params.userId}/iterations/${context.params.iterationId}/sessions`).doc(context.params.sessionId).get().then(async (sDoc) => {
            session = sDoc.data();

            // Challenger Road sessions are written to this collection for shot
            // counting, but friend notifications are handled by challengeSessionCreated.
            // Skip them here to avoid duplicate / misleading notifications.
            if (session?.is_challenger_road === true) return;

            // Build the notification title based on session data.
            const notifTitle = session != null
                ? `${getNotifName(user)} just took ${session.total} shots!`
                : `Look out! ${getNotifName(user)} is a shooting machine!`;

            if (user != null) {
                // Fan out a notification to every mutual teammate who has opted in.
                await db.collection(`teammates/${context.params.userId}/teammates`).get().then(async (tDoc) => {
                    teammates = tDoc.docs;

                    // Use Promise.all so the function waits for all notifications to be sent
                    // before it returns. forEach does not await async callbacks.
                    await Promise.all(teammates.map(async (t) => {
                        // FCM token lives on the *user* document, not the teammate relationship doc.
                        await db.collection("users").doc(t.id).get().then(async (tmDoc) => {
                            const friend = tmDoc.data();
                            const fcmToken = friend?.fcm_token ?? null;

                            // Use new per-friend mode logic only if the friend has explicitly
                            // configured friend_notification_mode; otherwise fall back to the
                            // legacy friend_notifications boolean so existing users are unaffected.
                            let shouldNotify = false;
                            const friendMode: string | undefined = friend?.friend_notification_mode;
                            if (friendMode != null) {
                                // New logic: respect the user's chosen mode.
                                if (friendMode === 'all') {
                                    shouldNotify = true;
                                } else if (friendMode === 'selected') {
                                    // Only notify if this friend has explicitly subscribed to the session author.
                                    const subDoc = await db
                                        .collection('users')
                                        .doc(t.id)
                                        .collection('friend_subscriptions')
                                        .doc(context.params.userId)
                                        .get();
                                    shouldNotify = subDoc.exists;
                                }
                                // 'off' → shouldNotify stays false
                            } else {
                                // Legacy logic: default to notifying unless explicitly opted out.
                                shouldNotify = friend?.friend_notifications !== false;
                            }

                            if (shouldNotify && fcmToken != null) {
                                // Use a notification payload so the OS displays it automatically,
                                // plus a fun randomised body from getFriendNotificationMessage.
                                const notifBody = getFriendNotificationMessage(
                                    getNotifName(user),
                                    getNotifName(friend),
                                );
                                const friendData = {
                                    "message": {
                                        "token": fcmToken,
                                        "notification": {
                                            "title": notifTitle,
                                            "body": notifBody,
                                        },
                                        // Data payload lets the Flutter app route the tap to /notifications.
                                        "data": {
                                            "type": "friend_session",
                                            "from_uid": context.params.userId,
                                        },
                                        "android": { "priority": "normal" },
                                        "apns": { "payload": { "aps": { "sound": "default" } } },
                                    }
                                };
                                logger.debug("Sending friend notification: " + JSON.stringify(friendData));
                                await sendFcmMessage(friendData);

                                // Write an in-app notification record so the recipient can view
                                // their friend's activity history in the notification centre.
                                try {
                                    await db
                                        .collection('users')
                                        .doc(t.id)
                                        .collection('notifications')
                                        .add({
                                            type: 'friend_session',
                                            from_uid: context.params.userId,
                                            from_name: getNotifName(user),
                                            shots: session?.total ?? 0,
                                            message: notifBody,
                                            created_at: admin.firestore.FieldValue.serverTimestamp(),
                                            read: false,
                                        });
                                } catch (notifErr) {
                                    logger.error('Error writing in-app notification:', notifErr);
                                }
                            }
                        });
                    }));

                    return true;
                }).catch((err) => {
                    logger.error("Error fetching teammate collection: " + err);
                    return null;
                });

                return true;
            } else {
                logger.warn("user is null, skipping friend notifications");
                return null;
            }
        }).catch((err) => {
            logger.error("Error fetching shooting session: " + err);
            return null;
        });
    }).catch((err) => {
        logger.error("Error fetching user: " + err);
        return null;
    });
});

// Update the iteration timestamp for caching purposes any time a session is updated
export const sessionUpdated = onDocumentUpdated({ document: "iterations/{userId}/iterations/{iterationId}/sessions/{sessionId}" }, async (event) => {
    const context = event;
    // Retrieve the user who will be receiving the notification
    await db.collection(`iterations/${context.params.userId}/iterations`).doc(`${context.params.iterationId}`).update({ 'updated_at': new Date(Date.now()) }).then((_) => true).catch((err) => {
        logger.log(`Error updating cache timestamp for iteration: ${context.params.iterationId}` + err);
        return null;
    });

    try {
        const sessionsSnap = await db.collection(`iterations/${context.params.userId}/iterations/${context.params.iterationId}/sessions`).get();
        await reconcileIterationTotals(
            context.params.userId,
            context.params.iterationId,
            sessionsSnap,
            event.data!.after.updateTime,
        );
    } catch (err) {
        logger.error('Error reconciling iteration totals after session update:', err);
    }

    // Call achievement logic after stats/weekly is updated
    let session: any = null;
    try {
        session = (await db.collection(`iterations/${context.params.userId}/iterations/${context.params.iterationId}/sessions`).doc(context.params.sessionId).get()).data();
    } catch (e) {
        logger.error('Error fetching session after update:', e);
    }
    if (session) {
        try {
            await updateAchievementsAfterSessionChange(context.params.userId, session);
        } catch (err) {
            logger.error('Error updating achievements after session update:', err);
        }
    }
});

// Update the iteration timestamp for caching purposes any time a session is deleted
export const sessionDeleted = onDocumentDeleted({ document: "iterations/{userId}/iterations/{iterationId}/sessions/{sessionId}" }, async (event) => {
    const context = event;
    // Account cleanup deletes sessions; don't write stats back for a removed user.
    if (!(await db.collection('users').doc(context.params.userId).get()).exists) return;
    // Update the iteration timestamp
    await db.collection(`iterations/${context.params.userId}/iterations`).doc(`${context.params.iterationId}`).update({ 'updated_at': new Date(Date.now()) }).catch((err) => {
        logger.log(`Error updating cache timestamp for iteration: ${context.params.iterationId}` + err);
        return null;
    });

    // --- Recalculate and write summary stats to /users/{userId}/stats/weekly ---
    try {
        const weekStart = getWeekStartEST();
        const sessionsSnap = await db.collection(`iterations/${context.params.userId}/iterations/${context.params.iterationId}/sessions`).orderBy('date', 'desc').get();
        await reconcileIterationTotals(
            context.params.userId,
            context.params.iterationId,
            sessionsSnap,
            Timestamp.fromDate(new Date(event.time)),
        );
        let recentSessions = [];
        let seasonTotalShots = 0;
        let seasonTotalShotsWithAccuracy = 0;
        let seasonTargetsHit = 0;
        let shotTypes = ['wrist', 'snap', 'slap', 'backhand'];
        let seasonShotTypeTotals = { wrist: 0, snap: 0, slap: 0, backhand: 0 };
        let seasonTargetsHitType = { wrist: 0, snap: 0, slap: 0, backhand: 0 };
        let seasonAccuracyType = { wrist: 0.0, snap: 0.0, slap: 0.0, backhand: 0.0 };

        for (const sessionDoc of sessionsSnap.docs) {
            const s = sessionDoc.data();
            // Only include sessions from the current week (on or after weekStart)
            let sessionDate = s.date;
            let jsDate = null;
            if (sessionDate && sessionDate.toDate) jsDate = sessionDate.toDate();
            else if (sessionDate instanceof Date) jsDate = sessionDate;
            if (jsDate && jsDate >= weekStart) {
                // Normalize duration to minutes if available
                let durationMinutes: number | null = null;
                if (typeof s.duration === 'number') {
                    durationMinutes = s.duration;
                } else if (typeof s.duration_seconds === 'number') {
                    durationMinutes = s.duration_seconds / 60.0;
                } else if (typeof s.duration_ms === 'number') {
                    durationMinutes = s.duration_ms / 60000.0;
                } else if (s.start_time && s.end_time) {
                    const start = s.start_time.toDate ? s.start_time.toDate() : (s.start_time instanceof Date ? s.start_time : null);
                    const end = s.end_time.toDate ? s.end_time.toDate() : (s.end_time instanceof Date ? s.end_time : null);
                    if (start && end) {
                        durationMinutes = (end.getTime() - start.getTime()) / 60000.0;
                    }
                }
                recentSessions.push({
                    date: s.date,
                    duration: durationMinutes,
                    shots: {
                        wrist: s.total_wrist || 0,
                        snap: s.total_snap || 0,
                        slap: s.total_slap || 0,
                        backhand: s.total_backhand || 0
                    },
                    targets_hit: {
                        wrist: s.wrist_targets_hit || 0,
                        snap: s.snap_targets_hit || 0,
                        slap: s.slap_targets_hit || 0,
                        backhand: s.backhand_targets_hit || 0
                    }
                });
            }
            seasonTotalShots += typeof s.total === 'number' ? s.total : 0;
            seasonShotTypeTotals.wrist += typeof s.total_wrist === 'number' ? s.total_wrist : 0;
            seasonShotTypeTotals.snap += typeof s.total_snap === 'number' ? s.total_snap : 0;
            seasonShotTypeTotals.slap += typeof s.total_slap === 'number' ? s.total_slap : 0;
            seasonShotTypeTotals.backhand += typeof s.total_backhand === 'number' ? s.total_backhand : 0;

            // Only include sessions with any targets_hit for accuracy stats
            const hasAccuracy = (s.wrist_targets_hit || 0) > 0 || (s.snap_targets_hit || 0) > 0 || (s.slap_targets_hit || 0) > 0 || (s.backhand_targets_hit || 0) > 0;
            if (hasAccuracy) {
                seasonTotalShotsWithAccuracy += typeof s.total === 'number' ? s.total : 0;
                seasonTargetsHitType.wrist += typeof s.wrist_targets_hit === 'number' ? s.wrist_targets_hit : 0;
                seasonTargetsHitType.snap += typeof s.snap_targets_hit === 'number' ? s.snap_targets_hit : 0;
                seasonTargetsHitType.slap += typeof s.slap_targets_hit === 'number' ? s.slap_targets_hit : 0;
                seasonTargetsHitType.backhand += typeof s.backhand_targets_hit === 'number' ? s.backhand_targets_hit : 0;
            }
        }

        seasonTargetsHit = Object.values(seasonTargetsHitType).reduce((a, b) => a + b, 0);
        // Calculate accuracy per shot type (only for sessions with accuracy)
        for (const type of shotTypes) {
            let shots = 0;
            let hits = seasonTargetsHitType[type as keyof typeof seasonTargetsHitType];
            for (const sessionDoc of sessionsSnap.docs) {
                const s = sessionDoc.data();
                const hasAccuracy = (s.wrist_targets_hit || 0) > 0 || (s.snap_targets_hit || 0) > 0 || (s.slap_targets_hit || 0) > 0 || (s.backhand_targets_hit || 0) > 0;
                if (hasAccuracy) {
                    if (type === 'wrist') shots += typeof s.total_wrist === 'number' ? s.total_wrist : 0;
                    if (type === 'snap') shots += typeof s.total_snap === 'number' ? s.total_snap : 0;
                    if (type === 'slap') shots += typeof s.total_slap === 'number' ? s.total_slap : 0;
                    if (type === 'backhand') shots += typeof s.total_backhand === 'number' ? s.total_backhand : 0;
                }
            }
            seasonAccuracyType[type as keyof typeof seasonAccuracyType] = shots > 0 ? (hits / shots) * 100.0 : 0.0;
        }
        const seasonAccuracy = seasonTotalShotsWithAccuracy > 0 ? (seasonTargetsHit / seasonTotalShotsWithAccuracy) * 100.0 : 0.0;

        // Write summary stats to /users/{userId}/stats/weekly
        const statsRef = db.collection('users').doc(context.params.userId).collection('stats').doc('weekly');
        await statsRef.set({
            week_start: getWeekStartEST(),
            total_sessions: sessionsSnap.docs.length,
            total_shots: seasonShotTypeTotals,
            targets_hit: seasonTargetsHitType,
            accuracy: seasonAccuracyType,
            season_total_shots: seasonTotalShots,
            season_total_shots_with_accuracy: seasonTotalShotsWithAccuracy,
            season_targets_hit: seasonTargetsHit,
            season_accuracy: seasonAccuracy,
            sessions: recentSessions
        });
    } catch (e) {
        logger.error('Error updating weekly stats after session deletion:', e);
    }

    // Call achievement logic after stats/weekly is updated
    try {
        await updateAchievementsAfterSessionDelete(context.params.userId);
    } catch (err) {
        logger.error('Error updating achievements after session deletion:', err);
    }
});

function getFriendNotificationMessage(playerName: string, teammateName: string): string {
    var messageTypeIndex = Math.floor(Math.random() * 3) + 1;
    switch (messageTypeIndex) {
        case 0:
            var messageIndex = Math.floor(Math.random() * (motivationalMessages.length - 1)) + 1;
            return motivationalMessages[messageIndex].replace("${playerName}", playerName).replace("${teammateName}", teammateName);
        case 1:
            var messageIndex = Math.floor(Math.random() * (teasingMessages.length - 1)) + 1;
            return teasingMessages[messageIndex].replace("${playerName}", playerName).replace("${teammateName}", teammateName);
        case 2:
            var messageIndex = Math.floor(Math.random() * (razzingMessages.length - 1)) + 1;
            return razzingMessages[messageIndex].replace("${playerName}", playerName).replace("${teammateName}", teammateName);
        default:
            var messageIndex = Math.floor(Math.random() * (friendlyMessages.length - 1)) + 1;
            return friendlyMessages[messageIndex].replace("${playerName}", playerName).replace("${teammateName}", teammateName);
    }
}

function getChallengeNotificationMessage(playerName: string, teammateName: string, challengeName: string, level: number): string {
    const messages = [
        `${playerName} just passed "${challengeName}" on Level ${level}. Can you do the same, ${teammateName}?`,
        `${playerName} passed a Level ${level} challenge: "${challengeName}".`,
        `${playerName} is making moves on Challenger Road - "${challengeName}" cleared!`,
        `${teammateName}, ${playerName} passed "${challengeName}". Your turn!`,
        `${playerName} checked off "${challengeName}" on Challenger Road Level ${level}.`,
        `${playerName} nailed "${challengeName}". Don't let them get too far ahead!`,
    ];
    return messages[Math.floor(Math.random() * messages.length)];
}

// Fan out a challenge completion notification to all opted-in friends.
// Extracted as a shared helper so it can be called from the Firestore trigger.
async function fanOutChallengeNotification(
    userId: string,
    user: any,
    challengeId: string,
    challengeName: string,
    level: number,
    shotsMade: number,
    shotsToPass: number,
): Promise<void> {
    const notifTitle = `${getNotifName(user)} passed "${challengeName}" on Challenger Road!`;

    const teammatesSnap = await db.collection(`teammates/${userId}/teammates`).get();
    await Promise.all(teammatesSnap.docs.map(async (t) => {
        const friendDoc = await db.collection('users').doc(t.id).get();
        const friend = friendDoc.data();
        const fcmToken = friend?.fcm_token ?? null;

        let shouldNotify = false;
        const friendMode: string | undefined = friend?.friend_notification_mode;
        if (friendMode != null) {
            if (friendMode === 'all') {
                shouldNotify = true;
            } else if (friendMode === 'selected') {
                const subDoc = await db
                    .collection('users').doc(t.id)
                    .collection('friend_subscriptions').doc(userId)
                    .get();
                shouldNotify = subDoc.exists;
            }
        } else {
            shouldNotify = friend?.friend_notifications !== false;
        }

        if (shouldNotify && fcmToken != null) {
            const notifBody = getChallengeNotificationMessage(
                getNotifName(user),
                getNotifName(friend),
                challengeName,
                level,
            );
            await sendFcmMessage({
                message: {
                    token: fcmToken,
                    notification: { title: notifTitle, body: notifBody },
                    data: { type: 'friend_challenge', from_uid: userId },
                    android: { priority: 'normal' },
                    apns: { payload: { aps: { sound: 'default' } } },
                }
            });
            try {
                await db.collection('users').doc(t.id).collection('notifications').add({
                    type: 'friend_challenge',
                    from_uid: userId,
                    from_name: getNotifName(user),
                    shots: shotsMade,
                    challenge_id: challengeId,
                    challenge_name: challengeName,
                    level: level,
                    shots_made: shotsMade,
                    shots_to_pass: shotsToPass,
                    message: notifBody,
                    created_at: admin.firestore.FieldValue.serverTimestamp(),
                    read: false,
                });
            } catch (notifErr) {
                logger.error('Error writing in-app challenge notification:', notifErr);
            }
        }
    }));
}

// Trigger: send friends a notification when a Challenger Road challenge is PASSED.
export const challengeSessionCreated = onDocumentCreated(
    { document: "users/{userId}/challenger_road_attempts/{attemptId}/challenge_sessions/{sessionId}" },
    async (event) => {
        const session = event.data?.data();
        if (!session) return;

        // Only notify on a pass - failed attempts are not shared.
        if (session.passed !== true) return;

        const userId = event.params.userId;
        const challengeId: string = session.challenge_id ?? '';
        const level: number = session.level ?? 1;
        const shotsMade: number = session.shots_made ?? 0;
        const shotsToPass: number = session.shots_to_pass ?? 0;

        const userDoc = await db.collection('users').doc(userId).get();
        const user = userDoc.data();
        if (!user) return;

        // Prefer the challenge name stored directly on the session document.
        // Older documents may not have it, so fall back to a collection group
        // lookup by document ID field before using the generic placeholder.
        let challengeName: string = session.challenge_name ?? '';
        if (!challengeName) {
            try {
                const challengeSnap = await db.collectionGroup('challenges').where('id', '==', challengeId).limit(1).get();
                challengeName = challengeSnap.empty ? '' : (challengeSnap.docs[0].data().name ?? '');
            } catch (e) {
                logger.warn('Could not look up challenge name, falling back to empty string:', e);
            }
        }
        if (!challengeName) challengeName = `Level ${level} challenge`;

        await fanOutChallengeNotification(userId, user, challengeId, challengeName, level, shotsMade, shotsToPass);
    }
);

// Teammate Notification Messages - kept short so they read well in the system tray.
const motivationalMessages = [
    "${playerName} just put in work. Your move, ${teammateName}!",
    "Don't let ${playerName} outwork you today, ${teammateName}!",
    "${playerName} is on the ice - are you, ${teammateName}?",
    "Keep up! ${playerName} just logged a session.",
    "${teammateName}, ${playerName} is setting the pace. Get out there!",
    "${playerName} is grinding. Time to match that energy!",
];

const teasingMessages = [
    "Another session from ${playerName}. Still watching, ${teammateName}?",
    "${playerName} didn't wait for you, ${teammateName}.",
    "Shots fired! ${playerName} is putting in reps.",
    "${playerName} is staying sharp. Step it up, ${teammateName}!",
    "Hot stick alert - ${playerName} just fired them up!",
    "${playerName} didn't take a day off. Will you, ${teammateName}?",
];

const razzingMessages = [
    "${playerName} just put you on notice, ${teammateName}.",
    "The gap is growing - ${playerName} just trained.",
    "${playerName} going off. Wake up, ${teammateName}!",
    "While you were away, ${playerName} was shooting.",
    "Tick tock, ${teammateName}. ${playerName} isn't slowing down.",
    "Someone call the fire department - ${playerName}'s on fire!",
];

const friendlyMessages = [
    "${playerName} just logged a session - nice work!",
    "Your friend ${playerName} hit the ice. How about you, ${teammateName}?",
    "Great session from ${playerName}! Keep the energy going.",
    "${playerName} is staying sharp out there. You next, ${teammateName}?",
    "Friendly nudge: ${playerName} just trained. 🏒",
    "${playerName} is putting up shots - see their progress in the app!",
];

// Helper: Check if achievement is completed based on achievement criteria, using stats/weekly
async function checkAchievementCompletion(userId: string, achievement: any, stats?: any): Promise<boolean> {
    // If stats not provided, fetch it
    let statsData = stats;
    if (!statsData) {
        const statsDoc = await db.collection('users').doc(userId).collection('stats').doc('weekly').get();
        statsData = (statsDoc && statsDoc.exists && statsDoc.data()) ? statsDoc.data() : {};
    }
    // Fetch user's timezone (default to America/Toronto)
    let userTimezone = 'America/Toronto';
    try {
        const userDoc = await db.collection('users').doc(userId).get();
        const userData = userDoc.exists ? userDoc.data() : undefined;
        if (userData && typeof userData.timezone === 'string' && userData.timezone.length > 0) {
            userTimezone = userData.timezone;
        }
    } catch (e) {
        // fallback to default
    }
    const sessions: any[] = Array.isArray(statsData.sessions) ? statsData.sessions : [];
    const style = achievement.style;
    const goalType = achievement.goalType;
    const shotType = achievement.shotType || achievement.primaryType || 'any';
    const secondaryType = achievement.shotTypeComparison || achievement.secondaryType || '';
    const goalValue = typeof achievement.goalValue === 'number' ? achievement.goalValue : 1;
    const secondaryValue = typeof achievement.secondaryValue === 'number' ? achievement.secondaryValue : 1;
    const requiredSessions = typeof achievement.sessions === 'number' ? achievement.sessions : 1;
    const targetAccuracy = typeof achievement.targetAccuracy === 'number' ? achievement.targetAccuracy : 100.0;
    const improvement = typeof achievement.improvement === 'number' ? achievement.improvement : 1.0;
    // Helper: get session time
    function getSessionTime(s: any) {
        if (!s || !s.date) return null;
        if (s.date.toDate) return s.date.toDate();
        if (s.date instanceof Date) return s.date;
        return null;
    }

    // Helper: Convert a Date to the user's timezone (or default)
    function toUserTimezone(date: Date | null): Date | null {
        if (!date) return null;
        // Use Intl.DateTimeFormat to get the correct hour/minute in user's timezone
        const options = { timeZone: userTimezone, hour12: false, year: 'numeric' as const, month: 'numeric' as const, day: 'numeric' as const, hour: 'numeric' as const, minute: 'numeric' as const, second: 'numeric' as const };
        const parts = new Intl.DateTimeFormat('en-US', options).formatToParts(date);
        const get = (type: string) => parseInt(parts.find(p => p.type === type)?.value || '0', 10);
        return new Date(
            get('year'),
            get('month') - 1,
            get('day'),
            get('hour'),
            get('minute'),
            get('second')
        );
    }
    // QUANTITY
    if (style === 'quantity') {
        // Only count sessions after dateAssigned (or week start)
        let cutoff = null;
        if (achievement.dateAssigned && achievement.dateAssigned.toDate) {
            cutoff = achievement.dateAssigned.toDate();
        } else if (statsData.week_start && statsData.week_start.toDate) {
            cutoff = statsData.week_start.toDate();
        }
        // Convert cutoff to user's timezone for accurate comparison
        const userTzCutoff = cutoff ? toUserTimezone(cutoff) : null;
        const relevantSessions = userTzCutoff
            ? sessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && (dt >= userTzCutoff);
            })
            : sessions;

        if (goalType === 'count_per_session') {
            // At least goalValue shots in requiredSessions consecutive sessions
            let metList = relevantSessions.map((s: any) => (s.shots?.[shotType] || 0) >= goalValue ? 1 : 0);
            let streak = 0;
            for (let i = 0; i < metList.length; i++) {
                if (metList[i] === 1) {
                    streak++;
                    if (streak >= requiredSessions) return true;
                } else {
                    streak = 0;
                }
            }
            return false;
        } else if (goalType === 'count_evening') {
            // Mark complete if there is at least one session after 7pm in user's timezone with at least goalValue shots
            for (const s of relevantSessions) {
                const dt = toUserTimezone(getSessionTime(s));
                if (dt && dt.getHours() >= 19) {
                    let shotCount = 0;
                    if (shotType === 'any') {
                        if (s.shots && typeof s.shots === 'object') {
                            for (const v of Object.values(s.shots)) {
                                if (typeof v === 'number') shotCount += v;
                            }
                        }
                    } else {
                        shotCount = s.shots?.[shotType] || 0;
                    }
                    if (shotCount >= goalValue) {
                        return true;
                    }
                }
            }
            return false;
        } else if (goalType === 'count_time') {
            // Take goalValue total shots (any types) in under timeLimit minutes in a single session
            const timeLimit = achievement.timeLimit || 10;
            const epsilon = 1e-6; // handle float rounding (e.g., 60s -> 1.0000001 min)
            for (const s of relevantSessions) {
                // Accept duration in minutes (preferred) or seconds/ms fallbacks
                let durationMinutes: number | null = null;
                if (typeof s.duration === 'number') {
                    durationMinutes = s.duration;
                } else if (typeof s.duration_seconds === 'number') {
                    durationMinutes = s.duration_seconds / 60.0;
                } else if (typeof s.duration_ms === 'number') {
                    durationMinutes = s.duration_ms / 60000.0;
                }
                if (durationMinutes !== null && durationMinutes <= timeLimit + epsilon) {
                    let sum = 0;
                    for (const v of Object.values(s.shots || {})) {
                        if (typeof v === 'number') sum += v as number;
                    }
                    if (sum >= goalValue) return true;
                }
            }
            return false;
        } else if (shotType === 'all') {
            // For 'all', must have at least goalValue of each type (wrist, snap, slap, backhand) summed across all relevant sessions
            const types = ['wrist', 'snap', 'slap', 'backhand'];
            const totals: { [key: string]: number } = { wrist: 0, snap: 0, slap: 0, backhand: 0 };
            for (const s of relevantSessions) {
                const shots = typeof s.shots === 'object' && s.shots !== null ? s.shots : {};
                for (const t of types) {
                    if (typeof shots[t] === 'number') {
                        totals[t] += shots[t];
                    }
                }
            }
            return types.every(t => totals[t] >= goalValue);
        } else if (shotType === 'any') {
            // Sum all types
            let sum = 0;
            for (const s of relevantSessions) {
                if (s.shots && typeof s.shots === 'object') {
                    for (const v of Object.values(s.shots)) {
                        if (typeof v === 'number') sum += v;
                    }
                }
            }
            return sum >= goalValue;
        } else {
            // Specific shot type
            let count = 0;
            for (const s of relevantSessions) {
                count += s.shots?.[shotType] || 0;
            }
            return count >= goalValue;
        }
    }
    // ACCURACY
    if (style === 'accuracy') {
        const isStreak = achievement.isStreak === true;
        // Only count sessions after dateAssigned (or week_start)
        let cutoff = null;
        if (achievement.dateAssigned && achievement.dateAssigned.toDate) {
            cutoff = achievement.dateAssigned.toDate();
        } else if (statsData.week_start && statsData.week_start.toDate) {
            cutoff = statsData.week_start.toDate();
        }
        // Convert cutoff to user's timezone for accurate comparison
        const userTzCutoff = cutoff ? toUserTimezone(cutoff) : null;
        const relevantSessions = userTzCutoff
            ? sessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && (dt >= userTzCutoff);
            })
            : sessions;

        // Helper: get per-session accuracy for the relevant goalType/shotType
        function getSessionAccuracy(s: any): number {
            // Prefer explicit accuracy field if present
            const accMap = s.accuracy || {};
            // If accuracy is present and valid, use it
            if (shotType === 'any') {
                const types = ['wrist', 'snap', 'slap', 'backhand'];
                let sum = 0, count = 0;
                for (const t of types) {
                    if (typeof accMap[t] === 'number') { sum += accMap[t]; count++; }
                    else if (s.targets_hit && s.shots && typeof s.targets_hit[t] === 'number' && typeof s.shots[t] === 'number' && s.shots[t] > 0) {
                        sum += (s.targets_hit[t] / s.shots[t]) * 100;
                        count++;
                    }
                }
                return count > 0 ? sum / count : 0;
            } else {
                if (typeof accMap[shotType] === 'number') {
                    return accMap[shotType];
                } else if (s.targets_hit && s.shots && typeof s.targets_hit[shotType] === 'number' && typeof s.shots[shotType] === 'number' && s.shots[shotType] > 0) {
                    return (s.targets_hit[shotType] / s.shots[shotType]) * 100;
                } else {
                    return 0;
                }
            }
        }

        if (goalType === 'accuracy_variety') {
            // Must hit targetAccuracy for all types in a single session
            const types = ['wrist', 'snap', 'slap', 'backhand'];
            for (const s of relevantSessions) {
                const accMap = s.accuracy || {};
                if (types.every(t => typeof accMap[t] === 'number' && accMap[t] >= targetAccuracy)) {
                    return true;
                }
            }
            return false;
        } else if (goalType === 'accuracy_morning') {
            // Morning session (before 10am in user's timezone) with required accuracy
            for (const s of relevantSessions) {
                const dt = toUserTimezone(getSessionTime(s));
                if (dt && dt.getHours() < 10) {
                    const acc = getSessionAccuracy(s);
                    if (acc >= targetAccuracy) {
                        return true;
                    }
                }
            }
            return false;
        } else {
            // Standard accuracy achievements (single or multiple sessions)
            let sessionAccuracies = [];
            let sessionHasShots = [];
            for (const s of relevantSessions) {
                const shots = s.shots?.[shotType] ?? 0;
                sessionHasShots.push(shots > 0);
                sessionAccuracies.push(getSessionAccuracy(s));
            }
            if (isStreak && requiredSessions > 1) {
                // Look for any sequence of requiredSessions consecutive sessions (with shots > 0) meeting accuracy
                for (let i = 0; i <= sessionAccuracies.length - requiredSessions; i++) {
                    let allMet = true;
                    for (let j = 0; j < requiredSessions; j++) {
                        if (!sessionHasShots[i + j] || sessionAccuracies[i + j] < targetAccuracy) {
                            allMet = false;
                            break;
                        }
                    }
                    if (allMet) {
                        return true;
                    }
                }
                return false;
            } else if (requiredSessions > 1) {
                // Non-streak: count up to requiredSessions sessions (with shots > 0) meeting accuracy
                let metCount = 0;
                for (let i = 0; i < sessionAccuracies.length && metCount < requiredSessions; i++) {
                    if (sessionHasShots[i] && sessionAccuracies[i] >= targetAccuracy) {
                        metCount++;
                    }
                }
                return metCount >= requiredSessions;
            } else {
                // Single session required
                for (let i = 0; i < sessionAccuracies.length; i++) {
                    if (sessionHasShots[i] && sessionAccuracies[i] >= targetAccuracy) {
                        return true;
                    }
                }
                return false;
            }
        }
    }
    // CONSISTENCY
    if (style === 'consistency') {
        // Only count sessions after dateAssigned (or week start)
        let cutoff = null;
        if (achievement.dateAssigned && achievement.dateAssigned.toDate) {
            cutoff = achievement.dateAssigned.toDate();
        } else if (statsData.week_start && statsData.week_start.toDate) {
            cutoff = statsData.week_start.toDate();
        }
        // Convert cutoff to user's timezone for accurate comparison
        const userTzCutoff = cutoff ? toUserTimezone(cutoff) : null;
        const relevantSessions = userTzCutoff
            ? sessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && (dt >= userTzCutoff);
            })
            : sessions;

        if (goalType === 'weekend_sessions') {
            // Must have at least one session on both Saturday and Sunday (user's timezone)
            let days = new Set<number>(relevantSessions.map((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt ? dt.getDay() : null;
            }).filter((d: number | null) => d !== null) as number[]);
            // Saturday = 6, Sunday = 0
            const hasSaturday = days.has(6);
            const hasSunday = days.has(0);
            // Only mark complete if both are present
            return hasSaturday && hasSunday;
        } else if (goalType === 'streak') {
            // Longest streak of consecutive days with sessions (user's timezone)
            let uniqueDays = Array.from(new Set<number>(relevantSessions.map((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt ? new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime() : null;
            }).filter((d: number | null) => d !== null) as number[])).sort((a, b) => a - b);
            let longestStreak = 0, currentStreak = 0, prevDay: number | null = null;
            for (const day of uniqueDays) {
                if (prevDay === null || day - prevDay === 86400000) { // 1 day in ms
                    currentStreak++;
                    if (currentStreak > longestStreak) longestStreak = currentStreak;
                } else {
                    currentStreak = 1;
                }
                prevDay = day;
            }
            // Only mark complete if streak meets or exceeds goalValue
            return longestStreak >= goalValue;
        } else if (goalType === 'early_sessions') {
            // Must have at least goalValue sessions before 7am (user's timezone)
            let count = relevantSessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && dt.getHours() < 7;
            }).length;
            return count >= goalValue;
        } else if (goalType === 'double_sessions') {
            // Must have at least goalValue days with 2+ sessions
            let dayCounts: { [key: string]: number } = {};
            for (const s of relevantSessions) {
                const dt = toUserTimezone(getSessionTime(s));
                if (dt) {
                    const key = `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
                    dayCounts[key] = (dayCounts[key] || 0) + 1;
                }
            }
            let doubleDays = Object.values(dayCounts).filter((v: number) => v >= 2).length;
            return doubleDays >= goalValue;
        } else if (goalType === 'morning_sessions') {
            // Must have at least goalValue sessions before 10am (user's timezone)
            let count = relevantSessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && dt.getHours() < 10;
            }).length;
            return count >= goalValue;
        } else if (goalType === 'sessions') {
            // Must have at least goalValue total sessions after cutoff
            return relevantSessions.length >= goalValue;
        } else {
            // Default fallback: total sessions
            return relevantSessions.length >= goalValue;
        }
    }
    // PROGRESS
    if (style === 'progress') {
        // Only count sessions after dateAssigned (or week start)
        let cutoff = null;
        if (achievement.dateAssigned && achievement.dateAssigned.toDate) {
            cutoff = achievement.dateAssigned.toDate();
        } else if (statsData.week_start && statsData.week_start.toDate) {
            cutoff = statsData.week_start.toDate();
        }
        // Convert cutoff to user's timezone for accurate comparison
        const userTzCutoff = cutoff ? toUserTimezone(cutoff) : null;
        const relevantSessions = userTzCutoff
            ? sessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && (dt >= userTzCutoff);
            })
            : sessions;

        if (goalType === 'improvement') {
            // Overall season_accuracy must meet improvement
            const seasonAccuracy = typeof statsData.season_accuracy === 'number' ? statsData.season_accuracy : 0;
            return seasonAccuracy >= improvement;
        } else if (goalType === 'improvement_variety') {
            // Improve accuracy by X% on all shot types
            const types = ['wrist', 'snap', 'slap', 'backhand'];
            let metTypes = 0;
            for (const t of types) {
                const acc = typeof statsData[`season_accuracy_${t}`] === 'number' ? statsData[`season_accuracy_${t}`] : 0;
                if (acc >= improvement) metTypes++;
            }
            return metTypes === types.length;
        } else if (goalType === 'improvement_evening') {
            // Improve accuracy in evening sessions (after 7pm)
            let metCount = 0, total = 0;
            for (const s of relevantSessions) {
                const dt = toUserTimezone(getSessionTime(s));
                if (dt && dt.getHours() >= 19 && s.accuracy) {
                    let acc = 0;
                    if (shotType === 'any') {
                        const values = Object.values(s.accuracy).filter((v: any) => typeof v === 'number') as number[];
                        acc = values.reduce((a: number, b: number) => a + b, 0) / (values.length || 1);
                    } else {
                        acc = typeof s.accuracy[shotType] === 'number' ? s.accuracy[shotType] : 0;
                    }
                    if (acc >= improvement) metCount++;
                    total++;
                }
            }
            return total > 0 && metCount === total;
        } else if (goalType === 'target_hits_increase') {
            // Hit X targets
            const hits = typeof statsData.season_targets_hit === 'number' ? statsData.season_targets_hit : 0;
            return hits >= improvement;
        } else if (goalType === 'improvement_sessions') {
            // Improve accuracy in at least N sessions
            let metCount = 0;
            for (const s of relevantSessions) {
                let acc = 0;
                if (s.accuracy) {
                    if (shotType === 'any') {
                        const values = Object.values(s.accuracy).filter((v: any) => typeof v === 'number') as number[];
                        acc = values.reduce((a: number, b: number) => a + b, 0) / (values.length || 1);
                    } else {
                        acc = typeof s.accuracy[shotType] === 'number' ? s.accuracy[shotType] : 0;
                    }
                }
                if (acc >= improvement) metCount++;
            }
            return metCount >= requiredSessions;
        } else {
            // Default: overall season_accuracy
            const seasonAccuracy = typeof statsData.season_accuracy === 'number' ? statsData.season_accuracy : 0;
            return seasonAccuracy >= improvement;
        }
    }
    // RATIO
    if (style === 'ratio') {
        // Only count sessions after dateAssigned (or week start)
        let cutoff = null;
        if (achievement.dateAssigned && achievement.dateAssigned.toDate) {
            cutoff = achievement.dateAssigned.toDate();
        } else if (statsData.week_start && statsData.week_start.toDate) {
            cutoff = statsData.week_start.toDate();
        }
        // Convert cutoff to user's timezone for accurate comparison
        const userTzCutoff = cutoff ? toUserTimezone(cutoff) : null;
        const relevantSessions = userTzCutoff
            ? sessions.filter((s: any) => {
                const dt = toUserTimezone(getSessionTime(s));
                return dt && (dt >= userTzCutoff);
            })
            : sessions;

        if (goalType === 'variety') {
            // Must have at least goalValue of each shot type in a single session
            const types = ['wrist', 'snap', 'slap', 'backhand'];
            for (const s of relevantSessions) {
                const shots = s.shots || {};
                if (types.every(t => (shots[t] || 0) >= goalValue)) {
                    return true;
                }
            }
            return false;
        } else if (goalType === 'ratio' || goalType === 'ratio_equal') {
            // Aggregate all sessions in the week to determine the ratio
            let primaryCount = 0, secondaryCount = 0;
            for (const s of relevantSessions) {
                const shots = s.shots || {};
                // Support multi-type (e.g. 'wrist+snap')
                if (shotType && shotType.includes('+')) {
                    for (const t of shotType.split('+')) {
                        primaryCount += shots[t] || 0;
                    }
                } else {
                    primaryCount += shots[shotType] || 0;
                }
                if (secondaryType && secondaryType.includes('+')) {
                    for (const t of secondaryType.split('+')) {
                        secondaryCount += shots[t] || 0;
                    }
                } else {
                    secondaryCount += shots[secondaryType] || 0;
                }
            }
            if (goalType === 'ratio_equal') {
                // Must be exactly equal and nonzero
                return primaryCount === secondaryCount && primaryCount > 0;
            } else {
                // e.g. 2:1 means primary/secondary >= 2, both must be nonzero
                return secondaryCount > 0 && primaryCount > 0 && (primaryCount / secondaryCount) >= (goalValue / secondaryValue);
            }
        }
    }
    // FUN/SOCIAL/OTHER: always return false (manual completion)
    if (style === 'fun' || style === 'social') {
        return false;
    }
    return false;
}



// Achievement logic as regular functions
async function updateAchievementsAfterSessionChange(userId: string, session: any) {
    // Get all weekly achievements for user
    const achievementsSnap = await db.collection('users').doc(userId).collection('achievements').get();
    // Debug logging removed
    const batch = db.batch();
    const statsDoc = await db.collection('users').doc(userId).collection('stats').doc('weekly').get();
    const stats = (statsDoc && statsDoc.exists && statsDoc.data()) ? statsDoc.data() : {};
    const newlyCompleted: any[] = [];
    for (const doc of achievementsSnap.docs) {
        const achievement = doc.data();
        const isManual = achievement?.style === 'fun' || achievement?.style === 'social' || achievement?.isBonus === true;
        if (isManual) {
            // Do not auto-toggle manual / bonus achievements; preserve manual completion state.
            continue;
        }
        const completed = await checkAchievementCompletion(userId, achievement, stats);
        if (completed && !achievement.completed) {
            batch.update(doc.ref, { completed: true, completed_at: require('firebase-admin').firestore.FieldValue.serverTimestamp() });
            newlyCompleted.push(achievement);
        } else if (!completed && achievement.completed) {
            batch.update(doc.ref, { completed: false, completed_at: null });
        }
    }
    await batch.commit();

    // Write in-app + push notifications for each newly completed achievement.
    for (const achievement of newlyCompleted) {
        const title = achievement.title ?? 'Achievement';
        const description = achievement.description ?? '';
        const msg = `You completed a weekly challenge: ${title}`;
        try {
            await db.collection('users').doc(userId).collection('notifications').add({
                type: 'achievement_completed',
                from_uid: userId,
                from_name: '',
                shots: 0,
                achievement_title: title,
                achievement_description: description,
                message: msg,
                created_at: admin.firestore.FieldValue.serverTimestamp(),
                read: false,
            });
        } catch (notifErr) {
            logger.error('Error writing achievement_completed notification:', notifErr);
        }
        // FCM push to the user themselves.
        try {
            const userDoc = await db.collection('users').doc(userId).get();
            const fcmToken: string | null = userDoc.data()?.fcm_token ?? null;
            if (fcmToken) {
                await sendFcmMessage({
                    message: {
                        token: fcmToken,
                        notification: { title: '🏆 Challenge Complete!', body: msg },
                        data: { type: 'achievement_completed' },
                        android: { priority: 'normal' },
                        apns: { payload: { aps: { sound: 'default' } } },
                    },
                });
            }
        } catch (fcmErr) {
            logger.error('Error sending achievement_completed FCM:', fcmErr);
        }
    }
}

async function updateAchievementsAfterSessionDelete(userId: string) {
    // On delete, re-check all achievements (could un-complete if needed)
    const achievementsSnap = await db.collection('users').doc(userId).collection('achievements').get();
    // Use the sessions array from stats/weekly
    const statsDoc = await db.collection('users').doc(userId).collection('stats').doc('weekly').get();
    const stats = (statsDoc && statsDoc.exists && statsDoc.data()) ? statsDoc.data() : {};
    const batch = db.batch();
    for (const doc of achievementsSnap.docs) {
        const achievement = doc.data();
        const isManual = achievement?.style === 'fun' || achievement?.style === 'social' || achievement?.isBonus === true;
        if (isManual) {
            // Preserve manual / bonus achievement completion; skip auto un-complete.
            continue;
        }
        const currentlyCompleted = achievement.completed === true;
        const shouldBeCompleted = await checkAchievementCompletion(userId, achievement, stats);
        if (currentlyCompleted && !shouldBeCompleted) {
            // Achievement no longer satisfied after deletion -> un-complete
            batch.update(doc.ref, { completed: false, completed_at: null });
        } else if (!currentlyCompleted && shouldBeCompleted) {
            // Achievement newly satisfied due to deletion (e.g., ratio balancing) -> complete it
            batch.update(doc.ref, { completed: true, completed_at: require('firebase-admin').firestore.FieldValue.serverTimestamp() });
        }
    }
    await batch.commit();
}

const ACHIEVEMENT_TIME_ZONE = 'America/New_York';

function getNewYorkDateParts(date: Date): { year: number, month: number, day: number, weekday: string } {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: ACHIEVEMENT_TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return {
        year: Number(values.year),
        month: Number(values.month),
        day: Number(values.day),
        weekday: values.weekday,
    };
}

function getNewYorkOffsetMinutes(date: Date): number {
    const part = new Intl.DateTimeFormat('en-US', {
        timeZone: ACHIEVEMENT_TIME_ZONE,
        timeZoneName: 'longOffset',
    }).formatToParts(date).find(value => value.type === 'timeZoneName')?.value || 'GMT-05:00';
    const match = part.match(/GMT([+-])(\d{2}):(\d{2})/);
    if (!match) return -5 * 60;
    const minutes = Number(match[2]) * 60 + Number(match[3]);
    return match[1] === '-' ? -minutes : minutes;
}

function newYorkMidnightUtc(year: number, month: number, day: number): Date {
    const middayUtc = new Date(Date.UTC(year, month - 1, day, 12));
    const offsetMinutes = getNewYorkOffsetMinutes(middayUtc);
    return new Date(Date.UTC(year, month - 1, day) - offsetMinutes * 60 * 1000);
}

// Helper: Get start of current week (Monday 12am America/New_York).
function getWeekStartEST(): Date {
    const now = new Date();
    const parts = getNewYorkDateParts(now);
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
    const localDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
    localDate.setUTCDate(localDate.getUTCDate() - ((weekday + 6) % 7));
    return newYorkMidnightUtc(localDate.getUTCFullYear(), localDate.getUTCMonth() + 1, localDate.getUTCDate());
}

function getAchievementWeekId(date: Date): string {
    const parts = getNewYorkDateParts(date);
    return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function timestampWeekId(value: any): string | null {
    const date = value?.toDate instanceof Function ? value.toDate() : value instanceof Date ? value : null;
    return date ? getAchievementWeekId(date) : null;
}

// Main scheduled function
export const assignWeeklyAchievements = onSchedule({ schedule: '0 5 * * 1', timeZone: 'America/New_York', timeoutSeconds: 1200 }, async (event) => {
    await assignAchievements(false, [], {});
});

export const testAssignAchievements = onRequest({ secrets: [ADMIN_KEY_SECRET] }, async (req, res) => {
    if (!requireAdminKey(req, res)) return; // auth guard
    let result = await assignAchievements(false, [], {});
    if (result.success) {
        res.status(200).send(result.message || 'Achievements assigned successfully');
    } else {
        res.status(500).send(result.message || 'Failed to assign achievements.');
    }
});

export const testAssignWeeklyAchievements = onRequest({ secrets: [ADMIN_KEY_SECRET] }, async (req, res) => {
    if (!requireAdminKey(req, res)) return; // auth guard
    // Set to true for testing every type of achievement, false for normal weekly run
    // In test mode, only userIds in req.body.userIds (array of strings) will be processed
    let result = await assignAchievements(true, req.body.userIds || ['L5sRMTzi6OQfW86iK62todmS7Gz2', 'bNyNJya3uwaNjH4eA8XWZcfZjYl2'], {});
    if (result.success) {
        res.status(200).send(result.message || 'Achievements assigned successfully');
    } else {
        res.status(500).send(result.message || 'Failed to assign achievements.');
    }
});

// New: Force-run normal weekly assignment logic (4 achievements, production algorithm) for specific users on demand.
// POST body: { "userIds": ["uid1", "uid2" ] }
export const assignWeeklyAchievementsForUsers = onRequest({ secrets: [ADMIN_KEY_SECRET] }, async (req, res) => {
    if (!requireAdminKey(req, res)) return; // auth guard
    if (req.method !== 'POST') {
        res.status(405).send('Use POST');
        return;
    }
    const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds.filter((v: any) => typeof v === 'string' && v.length > 0) : [];
    if (userIds.length === 0) {
        res.status(400).send('Provide JSON body { "userIds": ["uid"] }');
        return;
    }
    try {
        // test = false so only standard 4 achievements per user, using forceUsers to restrict scope
        const result = await assignAchievements(false, [], { forceUsers: userIds });
        if (result.success) {
            res.status(200).send(result.message || 'Weekly achievements (standard set) assigned for requested users.');
        } else {
            res.status(result.status || 500).send(result.message || 'Failed to assign achievements');
        }
    } catch (e: any) {
        res.status(500).send('Error assigning achievements: ' + (e?.message || String(e)));
    }
});

const templates: any[] = [
    // --- Quantity based ---
    { id: 'qty_wrist_easy', style: 'quantity', title: 'Wrist Shot Week', description: 'Take 30 wrist shots. You can spread them out over any sessions!', shotType: 'wrist', goalType: 'count', goalValue: 30, difficulty: 'Easy', proLevel: false, isBonus: false },
    { id: 'qty_snap_hard', style: 'quantity', title: 'Snap Shot Challenge', description: 'Take 60 snap shots. You can do it in any session(s)!', shotType: 'snap', goalType: 'count', goalValue: 60, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'qty_backhand_hardest', style: 'quantity', title: 'Backhand Mastery', description: 'Take 100 backhands. You can split them up however you want!', shotType: 'backhand', goalType: 'count', goalValue: 100, difficulty: 'Hardest', proLevel: false, isBonus: false },
    { id: 'qty_slap_impossible', style: 'quantity', title: 'Slap Shot Marathon', description: 'Take 200 slap shots. Spread them out over the week!', shotType: 'slap', goalType: 'count', goalValue: 200, difficulty: 'Impossible', proLevel: false, isBonus: false },
    { id: 'qty_mixed_medium', style: 'quantity', title: 'Mix It Up', description: 'Take at least 20 shots of each type (wrist, snap, backhand, slap).', shotType: 'all', goalType: 'count', goalValue: 20, difficulty: 'Medium', proLevel: false, isBonus: false },
    { id: 'qty_lefty_easy', style: 'quantity', title: 'Lefty Challenge', description: 'Take 25 shots with your non-dominant hand.', shotType: 'any', goalType: 'count', goalValue: 25, difficulty: 'Easy', proLevel: false, isBonus: false },
    { id: 'qty_speed_50', style: 'quantity', title: 'Speed Demon', description: 'Take 50 shots in under 10 minutes in a single session.', shotType: 'any', goalType: 'count_time', goalValue: 50, timeLimit: 10, difficulty: 'Medium', proLevel: false, isBonus: false },
    // { id: 'qty_rapidfire_20', style: 'quantity', title: 'Rapid Fire', description: 'Take 20 shots in 60 seconds or less.', shotType: 'any', goalType: 'count_time', goalValue: 20, timeLimit: 1, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'qty_balanced_40', style: 'quantity', title: 'Balanced Attack', description: 'Take 10 wrist, 10 snap, 10 backhand, and 10 slap shots.', shotType: 'all', goalType: 'count', goalValue: 10, difficulty: 'Medium', proLevel: false, isBonus: false },
    { id: 'qty_evening_25', style: 'quantity', title: 'Evening Shooter', description: 'Take 25 shots after 7pm in a single session.', shotType: 'any', goalType: 'count_evening', goalValue: 25, difficulty: 'Easy', proLevel: false, isBonus: false },
    // --- n shots for x sessions in a row ---
    { id: 'wrist_20_three_sessions', style: 'quantity', title: 'Wrist Shot Consistency', description: 'Take at least 20 wrist shots for any 3 sessions in a row. You can keep trying until you get it!', shotType: 'wrist', goalType: 'count_per_session', goalValue: 20, sessions: 3, difficulty: 'Medium', proLevel: false, isBonus: false },
    { id: 'snap_15_two_sessions', style: 'quantity', title: 'Snap Shot Streak', description: 'Take at least 15 snap shots for any 2 sessions in a row. Keep working at it!', shotType: 'snap', goalType: 'count_per_session', goalValue: 15, sessions: 2, difficulty: 'Easy', proLevel: false, isBonus: false },
    { id: 'backhand_10_four_sessions', style: 'quantity', title: 'Backhand Streak', description: 'Take at least 10 backhands for any 4 sessions in a row. You can keep trying until you get it!', shotType: 'backhand', goalType: 'count_per_session', goalValue: 10, sessions: 4, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'slap_15_three_sessions', style: 'quantity', title: 'Slap Shot Consistency', description: 'Take at least 15 slap shots for any 3 sessions in a row.', shotType: 'slap', goalType: 'count_per_session', goalValue: 15, sessions: 3, difficulty: 'Medium', proLevel: false, isBonus: false },
    // --- Creative/Generic ---
    { id: 'fun_celebration_easy', style: 'fun', title: 'Celebration Station', description: 'Come up with a new goal celebration and use it after every session!', shotType: '', goalType: 'celebration', goalValue: 1, difficulty: 'Easy', proLevel: false, isBonus: true },
    { id: 'fun_coach_hard', style: 'fun', title: 'Coach\'s Tip', description: 'Ask your coach or parent for a tip and try to use it in your next session.', shotType: '', goalType: 'coach_tip', goalValue: 1, difficulty: 'Hard', proLevel: false, isBonus: true },
    { id: 'fun_video_medium', style: 'fun', title: 'Video Star', description: 'Record a video of your best shot and share it with a friend or coach.', shotType: '', goalType: 'video', goalValue: 1, difficulty: 'Medium', proLevel: false, isBonus: true },
    { id: 'fun_trickshot_hard', style: 'fun', title: 'Trick Shot Showdown', description: 'Invent a new trick shot and attempt it in a session.', shotType: '', goalType: 'trickshot', goalValue: 1, difficulty: 'Hard', proLevel: false, isBonus: true },
    { id: 'fun_teamwork_easy', style: 'fun', title: 'Teamwork Makes the Dream Work', description: 'Help a teammate or sibling with their shooting.', shotType: '', goalType: 'teamwork', goalValue: 1, difficulty: 'Easy', proLevel: false, isBonus: true },
    { id: 'fun_music_easy', style: 'fun', title: 'Music Motivation', description: 'Create a playlist and shoot to your favorite songs.', shotType: '', goalType: 'music', goalValue: 1, difficulty: 'Easy', proLevel: false, isBonus: true },
    { id: 'social_share_easy', style: 'fun', title: 'Share the Love', description: 'Share your progress on social media or with a friend.', shotType: '', goalType: 'share', goalValue: 1, difficulty: 'Easy', proLevel: false, isBonus: true },
    { id: 'social_challenge_medium', style: 'fun', title: 'Challenge a Friend', description: 'Challenge a friend to a shooting contest.', shotType: '', goalType: 'challenge_friend', goalValue: 1, difficulty: 'Medium', proLevel: false, isBonus: true },
    { id: 'social_teamwork_hard', style: 'fun', title: 'Teamwork Triumph', description: 'Shoot pucks with at least 2 teammates.', shotType: '', goalType: 'teamwork_drill', goalValue: 1, difficulty: 'Hard', proLevel: false, isBonus: true },
    // --- Accuracy based (pro) ---
    { id: 'acc_wrist_70', style: 'accuracy', title: 'Wrist Wizard', description: 'Achieve 70% accuracy on wrist shots in a single session.', shotType: 'wrist', goalType: 'accuracy', targetAccuracy: 70.0, sessions: 1, difficulty: 'Medium', proLevel: true, isBonus: false, isStreak: false },
    { id: 'acc_snap_80', style: 'accuracy', title: 'Snap Supreme', description: 'Achieve 80% accuracy on snap shots in a single session.', shotType: 'snap', goalType: 'accuracy', targetAccuracy: 80.0, sessions: 1, difficulty: 'Hard', proLevel: true, isBonus: false, isStreak: false },
    { id: 'acc_backhand_60', style: 'accuracy', title: 'Backhand Bull', description: 'Achieve 60% accuracy on backhands in any 2 sessions.', shotType: 'backhand', goalType: 'accuracy', targetAccuracy: 60.0, sessions: 2, difficulty: 'Easy', proLevel: true, isBonus: false, isStreak: false },
    { id: 'acc_slap_75', style: 'accuracy', title: 'Slap Shot Specialist', description: 'Achieve 55% accuracy on slap shots in any 2 sessions.', shotType: 'slap', goalType: 'accuracy', targetAccuracy: 55.0, sessions: 2, difficulty: 'Medium', proLevel: true, isBonus: false, isStreak: false },
    { id: 'acc_morning_ace', style: 'accuracy', title: 'Morning Ace', description: 'Achieve 65% accuracy in a morning session (before 10am).', shotType: 'any', goalType: 'accuracy_morning', targetAccuracy: 65.0, sessions: 1, difficulty: 'Medium', proLevel: true, isBonus: false, isStreak: false },
    { id: 'acc_wrist_easy', style: 'accuracy', title: 'Wrist Shot Precision', description: 'Achieve 60% accuracy on wrist shots in any 2 sessions in a row. Keep trying until you get it!', shotType: 'wrist', goalType: 'accuracy', targetAccuracy: 60.0, sessions: 2, difficulty: 'Easy', proLevel: true, isBonus: false, isStreak: true },
    { id: 'acc_snap_hard', style: 'accuracy', title: 'Snap Shot Sniper', description: 'Achieve 70% accuracy on snap shots in any 3 sessions in a row. You can keep working at it all week!', shotType: 'snap', goalType: 'accuracy', targetAccuracy: 70.0, sessions: 3, difficulty: 'Hard', proLevel: true, isBonus: false, isStreak: true },
    { id: 'acc_backhand_hardest', style: 'accuracy', title: 'Backhand Bullseye', description: 'Achieve 80% accuracy on backhands in any 4 sessions in a row. Don\'t give up if you miss early!', shotType: 'backhand', goalType: 'accuracy', targetAccuracy: 80.0, sessions: 4, difficulty: 'Hardest', proLevel: true, isBonus: false, isStreak: true },
    { id: 'acc_slap_impossible', style: 'accuracy', title: 'Slap Shot Sharpshooter', description: 'Achieve 90% accuracy on slap shots in any 5 sessions in a row. You have all week to get there!', shotType: 'slap', goalType: 'accuracy', targetAccuracy: 90.0, sessions: 5, difficulty: 'Impossible', proLevel: true, isBonus: false, isStreak: true },
    // --- Ratio based ---
    { id: 'ratio_snap_slap_2to1', style: 'ratio', title: 'Snap to Slap', description: 'Take 2 snap shots for every 1 slap shot.', shotType: 'snap', shotTypeComparison: 'slap', primaryType: 'snap', secondaryType: 'slap', goalType: 'ratio', goalValue: 2, secondaryValue: 1, difficulty: 'Medium', proLevel: false, isBonus: false },
    { id: 'ratio_even_steven', style: 'ratio', title: 'Even Steven', description: 'Take an equal number of wrist and backhand shots.', shotType: 'wrist', shotTypeComparison: 'backhand', primaryType: 'wrist', secondaryType: 'backhand', goalType: 'ratio_equal', goalValue: 1, secondaryValue: 1, difficulty: 'Easy', proLevel: false, isBonus: false },
    { id: 'ratio_backhand_wrist_easy', style: 'ratio', title: 'Backhand Booster', description: 'Take 2 backhands for every 1 wrist shot you take.', shotType: 'backhand', shotTypeComparison: 'wrist', primaryType: 'backhand', secondaryType: 'wrist', goalType: 'ratio', goalValue: 2, secondaryValue: 1, difficulty: 'Easy', proLevel: false, isBonus: false },
    { id: 'ratio_backhand_snap_hard', style: 'ratio', title: 'Backhand vs Snap', description: 'Take 3 backhands for every 1 snap shot you take.', shotType: 'backhand', shotTypeComparison: 'snap', primaryType: 'backhand', secondaryType: 'snap', goalType: 'ratio', goalValue: 3, secondaryValue: 1, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'ratio_slap_snap_medium', style: 'ratio', title: 'Slap vs Snap', description: 'Take 2 slap shots for every 1 snap shot you take.', shotType: 'slap', shotTypeComparison: 'snap', primaryType: 'slap', secondaryType: 'snap', goalType: 'ratio', goalValue: 2, secondaryValue: 1, difficulty: 'Medium', proLevel: false, isBonus: false },
    { id: 'variety_master', style: 'quantity', title: 'Variety Master', description: 'Take at least 5 of each shot type (wrist, snap, backhand, slap) in a single session.', shotType: 'all', shotTypeComparison: '', primaryType: 'all', secondaryType: '', goalType: 'variety', goalValue: 5, difficulty: 'Medium', proLevel: false, isBonus: false },
    // --- Consistency ---
    { id: 'consistency_earlybird', style: 'consistency', title: 'Early Bird', description: 'Complete a shooting session before 7am three times.', shotType: '', goalType: 'early_sessions', goalValue: 3, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'consistency_doubleheader', style: 'consistency', title: 'Double Header', description: 'Complete two shooting sessions in one day.', shotType: '', goalType: 'double_sessions', goalValue: 1, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'consistency_weekendwarrior', style: 'consistency', title: 'Weekend Warrior', description: 'Complete a session on both Saturday and Sunday.', shotType: '', goalType: 'weekend_sessions', goalValue: 2, difficulty: 'Medium', proLevel: false, isBonus: false },
    { id: 'consistency_streak_five', style: 'consistency', title: 'Five Alive', description: 'Shoot pucks at least 5 days this week.', shotType: '', goalType: 'streak', goalValue: 5, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'consistency_daily_easy', style: 'consistency', title: 'Daily Shooter', description: 'Shoot pucks every day.', shotType: '', goalType: 'streak', goalValue: 7, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'consistency_sessions_hard', style: 'consistency', title: 'Session Grinder', description: 'Complete 5 shooting sessions. If you miss a day, you can still finish strong!', shotType: '', goalType: 'sessions', goalValue: 5, difficulty: 'Hard', proLevel: false, isBonus: false },
    { id: 'consistency_morning_medium', style: 'consistency', title: 'Morning Warrior', description: 'Complete 3 morning shooting sessions (before 10am).', shotType: '', goalType: 'morning_sessions', goalValue: 3, difficulty: 'Medium', proLevel: false, isBonus: false },
    // --- Progress ---
    { id: 'progress_wrist_improve_easy', style: 'progress', title: 'Wrist Shot Progress', description: 'Improve your wrist shot accuracy by 5%. Progress counts, even if it takes a few tries!', shotType: 'wrist', goalType: 'improvement', improvement: 5, difficulty: 'Easy', proLevel: true, isBonus: false },
    { id: 'progress_snap_improve_hard', style: 'progress', title: 'Snap Shot Progress', description: 'Improve your snap shot accuracy by 10%. You can keep working at it all week!', shotType: 'snap', goalType: 'improvement', improvement: 10, difficulty: 'Hard', proLevel: true, isBonus: false },
    { id: 'progress_target_hits', style: 'progress', title: 'Target Hitter', description: 'Hit 100 targets.', shotType: 'any', goalType: 'target_hits_increase', improvement: 100, difficulty: 'Easy', proLevel: true, isBonus: false },
];

async function assignAchievements(
    test: Boolean,
    userIds: Array<string>,
    options?: { forceUsers?: string[], suppressNotifications?: boolean },
): Promise<any> {
    const weekStart = getWeekStartEST();
    const weekId = getAchievementWeekId(weekStart);
    try {
        const failedUserIds: string[] = [];
        const now = new Date();
        const RECENT_ACTIVITY_DAYS = 7;
        const MAX_SCHEDULED_USERS = 5000;
        const recentActivityCutoff = new Date(now.getTime() - RECENT_ACTIVITY_DAYS * 24 * 60 * 60 * 1000);
        // Determine which users to process
        let userDocs: Array<{ id: string, data: () => any }> = [];
        // Priority 1: explicit forceUsers option
        let idsToProcess: string[] = Array.isArray(options?.forceUsers) && options!.forceUsers!.length > 0
            ? options!.forceUsers as string[]
            : [];
        // Priority 2: in test mode, use provided userIds
        if (idsToProcess.length === 0 && test && Array.isArray(userIds) && userIds.length > 0) {
            idsToProcess = userIds;
        }
        if (idsToProcess.length > 0) {
            for (const uid of idsToProcess) {
                const doc = await db.collection('users').doc(uid).get();
                if (doc.exists) {
                    userDocs.push({ id: doc.id, data: () => doc.data() });
                }
            }
        } else {
            // The scheduler is only a proactive fast path. Bound both its
            // query window and user count; authenticated app startup provides
            // the complete lazy fallback for everyone else.
            const usersSnap = await db.collection('users')
                .where('last_seen', '>=', recentActivityCutoff)
                .orderBy('last_seen', 'desc')
                .limit(MAX_SCHEDULED_USERS)
                .get();
            userDocs = usersSnap.docs.map(d => ({ id: d.id, data: () => d.data() }));
        }

        for (const userDoc of userDocs) {
            const userId = userDoc.id;
            const assignmentMetaRef = db.collection('users').doc(userId).collection('meta').doc('achievementWeek');
            try {
                // In test mode, idsToProcess already limits processing; no extra filtering needed
                const userData = userDoc.data();
                const playerAge = userData.age || 18;

                // --- Gather all achievements for metrics (before deleting) ---
                const allAchievementsSnap = await db.collection('users').doc(userId).collection('achievements').where('time_frame', '==', 'week').get();
                const allAchievements = allAchievementsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                const previousWeeklyAchievementKeys = new Set<string>();
                for (const doc of allAchievementsSnap.docs) {
                    const achievement = doc.data();
                    const assignedWeekId = timestampWeekId(achievement.dateAssigned);
                    if (assignedWeekId === null || assignedWeekId === weekId) continue;
                    if (typeof achievement.id === 'string') previousWeeklyAchievementKeys.add(`id:${achievement.id}`);
                    if (typeof achievement.title === 'string') previousWeeklyAchievementKeys.add(`title:${achievement.title}`);
                }

                // Legacy users do not have achievementWeek metadata. Derive it
                // from their existing assignments once and backfill the marker.
                const alreadyCurrent = !test &&
                    allAchievementsSnap.docs.length === 4 &&
                    allAchievementsSnap.docs.every(doc => timestampWeekId(doc.data().dateAssigned) === weekId);
                if (alreadyCurrent) {
                    await assignmentMetaRef.set({
                        weekId,
                        status: 'complete',
                        assignedAt: Timestamp.fromDate(weekStart),
                        updatedAt: Timestamp.now(),
                        achievementCount: allAchievementsSnap.docs.length,
                    }, { merge: true });
                    continue;
                }

                // Claim this user's week transactionally so simultaneous app
                // launches/devices cannot generate duplicate assignments.
                const claimed = await db.runTransaction(async transaction => {
                    const meta = await transaction.get(assignmentMetaRef);
                    const data = meta.data() || {};
                    if (!test &&
                        data.weekId === weekId &&
                        data.status === 'complete' &&
                        data.achievementCount === 4) return false;
                    if (!test && data.weekId === weekId && data.status === 'assigning') {
                        const updatedAt = data.updatedAt?.toDate instanceof Function ? data.updatedAt.toDate() : null;
                        if (updatedAt && Date.now() - updatedAt.getTime() < 5 * 60 * 1000) return false;
                    }
                    transaction.set(assignmentMetaRef, {
                        weekId,
                        status: 'assigning',
                        updatedAt: Timestamp.now(),
                    }, { merge: true });
                    return true;
                });
                if (!claimed) continue;
            // Count total completed (including bonus) for this week
            const completedThisWeek = allAchievements.filter(a => (a as any).completed === true).length;
            // Count non-bonus achievements assigned this week
            const nonBonusThisWeek = allAchievements.filter(a => !(a as any).isBonus);
            // Count non-bonus completed this week
            const nonBonusCompletedThisWeek = nonBonusThisWeek.filter(a => (a as any).completed === true).length;
            // Roll history forward once per source week. This transaction makes
            // retries safe if assignment fails after history is updated.
            const sourceWeekIds = new Set(
                allAchievementsSnap.docs
                    .map(doc => timestampWeekId(doc.data().dateAssigned))
                    .filter((id): id is string => id !== null && id !== weekId),
            );
            const sourceWeekId = sourceWeekIds.size === 1 ? Array.from(sourceWeekIds)[0] : null;
            if (sourceWeekId) {
                const historyRef = db.collection('users').doc(userId).collection('stats').doc('history');
                await db.runTransaction(async transaction => {
                    const historyDoc = await transaction.get(historyRef);
                    const history = historyDoc.data() || {};
                    if (history.lastAchievementWeekRolledUp === sourceWeekId) return;

                    const prevStreak = typeof history.weeklyAllCompletedStreak === 'number'
                        ? history.weeklyAllCompletedStreak : 0;
                    const prevTotal = typeof history.totalAchievementsCompleted === 'number'
                        ? history.totalAchievementsCompleted : 0;
                    const completedAllRequired = nonBonusThisWeek.length > 0 &&
                        nonBonusCompletedThisWeek === nonBonusThisWeek.length;
                    const weeklyAllCompletedStreak = completedAllRequired ? prevStreak + 1 : 0;

                    transaction.set(historyRef, {
                        totalAchievementsCompleted: prevTotal + completedThisWeek,
                        weeklyAllCompletedStreak,
                        bestWeeklyAllCompletedStreak: Math.max(
                            typeof history.bestWeeklyAllCompletedStreak === 'number'
                                ? history.bestWeeklyAllCompletedStreak : 0,
                            weeklyAllCompletedStreak,
                        ),
                        lastAchievementWeekRolledUp: sourceWeekId,
                    }, { merge: true });
                });
            }

            // --- Move completed achievements to stats/history/completed_achievements before deleting ---
            const movePromises: Promise<any>[] = [];
            const completedAchievements = allAchievementsSnap.docs.filter(doc => (doc.data() as any).completed === true);
            const completedAchievementsCollection = db.collection('users').doc(userId).collection('stats').doc('history').collection('completed_achievements');
            for (const doc of completedAchievements) {
                // Save the achievement data with its original Firestore ID for traceability
                const achievementData = doc.data();
                // Optionally, add a timestamp for when it was archived
                achievementData.archivedAt = new Date();
                movePromises.push(
                    completedAchievementsCollection.doc(doc.id).set(achievementData, { merge: true })
                );
            }
            await Promise.all(movePromises);

            // --- Delete ALL achievements (no time_frame filter) to ensure stale docs without the field are also removed ---
            const allAchievementsFullSnap = await db.collection('users').doc(userId).collection('achievements').get();
            const deletePromises: Promise<any>[] = [];
            allAchievementsFullSnap.forEach(doc => {
                deletePromises.push(doc.ref.delete());
            });
            await Promise.all(deletePromises);

            // --- Reset swapCount at the start of the week ---
            const swapMetaRef = db.collection('users').doc(userId).collection('meta').doc('achievementSwaps');
            await swapMetaRef.set({ swapCount: 0 }, { merge: true });

            // --- Use summary stats from /users/{userId}/stats/weekly ---
            // (re-load stats for use below)
            const statsDoc = await db.collection('users').doc(userId).collection('stats').doc('weekly').get();
            let stats = statsDoc.exists ? statsDoc.data() || {} : {};
            const shotTypes = ['wrist', 'snap', 'slap', 'backhand'];
            const sessionShotCounts: { [key: string]: number[] } = {};
            const sessionAccuracies: { [key: string]: number[] } = {};
            for (const type of shotTypes) {
                sessionShotCounts[type] = (stats.sessions || []).map((s: any) => s.shots?.[type] ?? 0);
                // Only include sessions with targets_hit for this shot type in accuracy calculations
                const sessionsWithAccuracy = (stats.sessions || []).filter((s: any) => s.targets_hit && typeof s.targets_hit[type] === 'number');
                sessionAccuracies[type] = sessionsWithAccuracy.map((s: any) => {
                    const shots = s.shots?.[type] ?? 0;
                    const hits = s.targets_hit?.[type] ?? 0;
                    return shots > 0 ? (hits / shots) * 100 : 0;
                });

                // Calculate season totals
                // All shots for this shot type (season)
                const seasonTotalShots = (stats.sessions || []).reduce((sum: number, s: any) => sum + (s.shots?.[type] ?? 0), 0);
                // Only shots from sessions with accuracy tracking (season)
                const seasonTotalShotsWithAccuracy = sessionsWithAccuracy.reduce((sum: number, s: any) => sum + (s.shots?.[type] ?? 0), 0);
                // Attach to stats for later use if needed
                if (!stats._seasonTotals) stats._seasonTotals = {};
                stats._seasonTotals[type] = {
                    all: seasonTotalShots,
                    withAccuracy: seasonTotalShotsWithAccuracy
                };
            }

            // --- RevenueCat Firestore Extension: Check if user is pro (new field structure) ---
            let isPro = false;
            try {
                const entitlements = userData.entitlements || {};
                const pro = entitlements.pro || {};
                if (pro && typeof pro.expires_date === 'string') {
                    const expires = new Date(pro.expires_date);
                    if (expires > new Date()) {
                        isPro = true;
                    }
                }
            } catch (e) {
                isPro = false;
            }

            // --- Assignment Logic Ported from Dart ---
            const difficultyMap: { [key: string]: string[] } = {
                u7: ['Easy', 'Medium', 'Hard'],
                u9: ['Easy', 'Medium', 'Hard'],
                u11: ['Easy', 'Medium', 'Hard'],
                u13: ['Easy', 'Medium', 'Hard', 'Hardest'],
                u15: ['Easy', 'Medium', 'Hard', 'Hardest'],
                u18: ['Easy', 'Medium', 'Hard', 'Hardest', 'Impossible'],
                adult: ['Easy', 'Medium', 'Hard', 'Hardest', 'Impossible'],
            };

            let ageGroup = 'adult';
            if (playerAge < 7) ageGroup = 'u7';
            else if (playerAge < 9) ageGroup = 'u9';
            else if (playerAge < 11) ageGroup = 'u11';
            else if (playerAge < 13) ageGroup = 'u13';
            else if (playerAge < 15) ageGroup = 'u15';
            else if (playerAge < 18) ageGroup = 'u18';

            // Difficulty mapping for templates
            const allowed = difficultyMap[ageGroup] || ['Easy'];
            // Map 'Impossible' and 'Hardest' for younger groups
            function mapDifficulty(template: any) {
                let mapped = template.difficulty;
                if (['u7', 'u9', 'u11'].includes(ageGroup) && (template.difficulty === 'Hardest' || template.difficulty === 'Impossible')) {
                    mapped = 'Hard';
                } else if (['u13', 'u15'].includes(ageGroup) && template.difficulty === 'Impossible') {
                    mapped = 'Hardest';
                }
                return mapped;
            }

            // --- Skill-based substitutions ---
            // Calculate user skill metrics
            // Average accuracy per shot type
            const avgAccuracies: { [key: string]: number } = {};
            const avgShotsPerSession: { [key: string]: number } = {};
            for (const type of shotTypes) {
                const accArr = sessionAccuracies[type] || [];
                avgAccuracies[type] = accArr.length ? accArr.reduce((a, b) => a + b, 0) / accArr.length : 0;
                const shotsArr = sessionShotCounts[type] || [];
                avgShotsPerSession[type] = shotsArr.length ? shotsArr.reduce((a, b) => a + b, 0) / shotsArr.length : 0;
            }

            // Helper: substitute values in a template
            function substituteTemplate(tmpl: any): any {
                let t = { ...tmpl };
                // --- Find weakest/lagging shot type ---
                let weakestType = null;
                let lowestAcc = Infinity;
                for (const type of Object.keys(avgAccuracies)) {
                    if (avgAccuracies[type] < lowestAcc && avgAccuracies[type] > 0) {
                        lowestAcc = avgAccuracies[type];
                        weakestType = type;
                    }
                }
                let laggingType = null;
                let lowestShots = Infinity;
                for (const type of Object.keys(avgShotsPerSession)) {
                    if (avgShotsPerSession[type] < lowestShots && avgShotsPerSession[type] > 0) {
                        lowestShots = avgShotsPerSession[type];
                        laggingType = type;
                    }
                }

                // --- Accuracy ---
                if (t.style === 'accuracy' && t.shotType && t.targetAccuracy) {
                    if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && weakestType && t.shotType !== weakestType) {
                        t.shotType = weakestType;
                        t.title = `${weakestType.charAt(0).toUpperCase() + weakestType.slice(1)} Accuracy Focus`;
                    }
                    // Ensure isStreak is set correctly for streak templates
                    if (typeof t.isStreak !== 'boolean') {
                        t.isStreak = false;
                    }
                    let sessionAccuracies: number[] = [];
                    if (stats.sessions && Array.isArray(stats.sessions)) {
                        for (const s of stats.sessions) {
                            const shots = s.shots?.[t.shotType] ?? 0;
                            const hits = s.targets_hit?.[t.shotType] ?? 0;
                            if (shots > 0) {
                                sessionAccuracies.push((hits / shots) * 100);
                            }
                        }
                    }
                    let avg = sessionAccuracies.length ? sessionAccuracies.reduce((a, b) => a + b, 0) / sessionAccuracies.length : 0;
                    let bump = (t.sessions && t.sessions > 1) ? 2.5 : 5.0;
                    let reasonableMin = 25;
                    let templateDefault = t.targetAccuracy;
                    let rawTarget = avg + bump;
                    let roundedTarget = Math.round(rawTarget / 2) * 2;
                    if (rawTarget < templateDefault) {
                        t.targetAccuracy = Math.max(reasonableMin, Math.min(roundedTarget, templateDefault));
                    } else {
                        t.targetAccuracy = Math.min(Math.max(templateDefault, roundedTarget), 100);
                    }
                    let sessionPhrase = '';
                    if (t.sessions) {
                        if (t.isStreak === true) {
                            sessionPhrase = ` in any ${t.sessions} consecutive session${t.sessions > 1 ? 's' : ''}`;
                        } else {
                            sessionPhrase = ` in any ${t.sessions} session${t.sessions > 1 ? 's' : ''}`;
                        }
                    }
                    // Linguistically correct shot type phrases
                    function shotTypeLabel(type: string) {
                        if (type === 'backhand') return 'backhands';
                        if (type === 'wrist') return 'wrist shots';
                        if (type === 'snap') return 'snap shots';
                        if (type === 'slap') return 'slap shots';
                        if (type === 'all') return 'all shot types';
                        if (type === 'any') return '';
                        return type;
                    }
                    let shotTypePhrase = shotTypeLabel(t.shotType);
                    if (t.shotType === 'any') {
                        t.description = t.isStreak
                            ? `Achieve ${t.targetAccuracy}% accuracy in any${sessionPhrase}.`
                            : `Achieve ${t.targetAccuracy}% accuracy in any${sessionPhrase}.`;
                    } else {
                        t.description = t.isStreak
                            ? `Achieve ${t.targetAccuracy}% accuracy on ${shotTypePhrase}${sessionPhrase}.`
                            : `Achieve ${t.targetAccuracy}% accuracy on ${shotTypePhrase}${sessionPhrase}.`;
                    }
                }
                // --- Quantity ---
                if (t.style === 'quantity' && t.goalValue) {
                    // Only substitute for wrist, snap, backhand, slap
                    if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && laggingType && t.shotType !== laggingType) {
                        t.shotType = laggingType;
                        t.title = `${laggingType.charAt(0).toUpperCase() + laggingType.slice(1)} Shot Challenge`;
                    }
                    // Linguistically correct shot type phrases
                    function shotTypeLabel(type: string) {
                        if (type === 'backhand') return 'backhands';
                        if (type === 'wrist') return 'wrist shots';
                        if (type === 'snap') return 'snap shots';
                        if (type === 'slap') return 'slap shots';
                        if (type === 'all') return 'all shot types';
                        if (type === 'any') return 'shots';
                        return type;
                    }
                    // Personalize count_time using user's average shots per minute per session
                    if (t.goalType === 'count_time') {
                        // Compute per-session SPM and then average across sessions
                        let spmSum = 0;
                        let spmCount = 0;
                        const sess = Array.isArray(stats.sessions) ? stats.sessions : [];
                        for (const s of sess) {
                            const duration = typeof s.duration === 'number' ? s.duration : null; // minutes
                            if (!duration || duration <= 0) continue;
                            let totalShots = 0;
                            const shots = s.shots && typeof s.shots === 'object' ? s.shots : {};
                            for (const v of Object.values(shots)) {
                                if (typeof v === 'number') totalShots += v as number;
                            }
                            if (totalShots > 0) {
                                spmSum += totalShots / duration;
                                spmCount += 1;
                            }
                        }
                        const avgSpm = spmCount > 0 ? spmSum / spmCount : 0;
                        if (avgSpm > 0 && typeof t.goalValue === 'number') {
                            const estMinutes = t.goalValue / avgSpm;
                            const bufferFactor = 1.1; // 10% buffer
                            const desired = Math.max(1, Math.ceil(estMinutes * bufferFactor));
                            const defaultLimit = (typeof t.timeLimit === 'number' && t.timeLimit > 0) ? t.timeLimit : 10;
                            // Do not make it harder than template default; only tighten for faster users
                            t.timeLimit = Math.max(1, Math.min(defaultLimit, desired));
                        }
                    }
                    if (t.goalType === 'count_per_session') {
                        t.description = `Take at least ${t.goalValue} ${shotTypeLabel(t.shotType)} for any ${t.sessions} session${t.sessions > 1 ? 's' : ''} in a row.`;
                    } else if (t.goalType === 'count_evening') {
                        t.description = `Take ${t.goalValue} ${shotTypeLabel(t.shotType)} after 7pm in a single session.`;
                    } else if (t.goalType === 'count_time') {
                        t.description = `Take ${t.goalValue} ${shotTypeLabel(t.shotType)} in under ${t.timeLimit || 10} minute${(t.timeLimit || 10) > 1 ? 's' : ''} in a single session.`;
                    } else if (t.shotType === 'all') {
                        t.description = `Take at least ${t.goalValue} of each shot type (wrist, snap, backhand, slap) this week.`;
                    } else if (t.shotType === 'any') {
                        t.description = `Take ${t.goalValue} shots (any type) this week.`;
                    } else {
                        t.description = `Take ${t.goalValue} ${shotTypeLabel(t.shotType)} this week.`;
                    }
                }
                // --- Ratio ---
                if (t.style === 'ratio' && t.goalValue && t.secondaryValue) {
                    // Always use the originally assigned types for description
                    function shotTypeLabel(type: string, count: number) {
                        if (type === 'backhand') return count === 1 ? 'backhand' : 'backhands';
                        if (type === 'wrist') return count === 1 ? 'wrist shot' : 'wrist shots';
                        if (type === 'snap') return count === 1 ? 'snap shot' : 'snap shots';
                        if (type === 'slap') return count === 1 ? 'slap shot' : 'slap shots';
                        if (type === 'all') return 'all shot types';
                        if (type === 'any') return count === 1 ? 'shot' : 'shots';
                        return count === 1 ? type : type + 's';
                    }
                    const descPrimary = t.shotType || t.primaryType || '';
                    const descSecondary = t.shotTypeComparison || t.secondaryType || '';
                    const primaryLabel = shotTypeLabel(descPrimary, t.goalValue);
                    const secondaryLabel = shotTypeLabel(descSecondary, t.secondaryValue);
                    t.description = `Take ${t.goalValue} ${primaryLabel} for every ${t.secondaryValue} ${secondaryLabel}.`;
                }
                // --- Progress ---
                if (t.style === 'progress' && t.shotType && t.improvement) {
                    // Skill-based substitution for progress
                    // Only substitute for wrist, snap, backhand, slap
                    if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && weakestType && t.shotType !== weakestType) {
                        t.shotType = weakestType;
                        t.title = `${weakestType.charAt(0).toUpperCase() + weakestType.slice(1)} Progress`;
                    }
                    // Personalize improvement value based on user's average accuracy
                    let avg = avgAccuracies[t.shotType] || 0;
                    let bump = t.improvement;
                    // If user is below 40% accuracy, set a lower improvement target, else use template or a small bump
                    if (avg > 0 && avg < 40) {
                        bump = Math.max(2, Math.round((40 - avg) / 4));
                    } else if (avg >= 40 && avg < 60) {
                        bump = Math.max(t.improvement, 3);
                    } else if (avg >= 60) {
                        bump = Math.max(t.improvement, 2);
                    }
                    t.improvement = bump;
                    t.description = t.goalType === 'improvement_variety'
                        ? `Improve your accuracy by at least ${bump}% on all shot types.`
                        : `Improve your ${t.shotType} accuracy by ${bump}%. Progress counts, even if it takes a few tries!`;
                }
                // --- Consistency ---
                if (t.style === 'consistency' && t.goalType && t.goalValue) {
                    // Skill-based substitution for consistency
                    // Only substitute for wrist, snap, backhand, slap if shotType is present
                    if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && laggingType && t.shotType !== laggingType) {
                        t.shotType = laggingType;
                        t.title = `${laggingType.charAt(0).toUpperCase() + laggingType.slice(1)} Consistency`;
                    }
                    // Personalize goalValue based on user's average sessions or shots
                    let avgSessions = stats.sessions ? stats.sessions.length : 0;
                    // For streaks, set goalValue to at least 2 or 3 if user is active, else use template
                    if (t.goalType === 'streak') {
                        if (avgSessions >= 5) {
                            t.goalValue = Math.max(t.goalValue, 5);
                        } else if (avgSessions >= 3) {
                            t.goalValue = Math.max(t.goalValue, 3);
                        }
                        t.description = `Complete a ${t.goalValue} day shooting streak.`;
                    } else if (t.goalType === 'sessions') {
                        if (avgSessions > 0) {
                            t.goalValue = Math.max(t.goalValue, Math.ceil(avgSessions * 1.2));
                        }
                        t.description = `Complete ${t.goalValue} shooting sessions this week.`;
                    } else if (t.goalType === 'early_sessions') {
                        t.description = `Complete a shooting session before 7am ${t.goalValue} time${t.goalValue > 1 ? 's' : ''}.`;
                    } else if (t.goalType === 'double_sessions') {
                        t.description = `Complete two shooting sessions in one day, ${t.goalValue} time${t.goalValue > 1 ? 's' : ''}.`;
                    } else if (t.goalType === 'weekend_sessions') {
                        t.description = `Complete a session on both Saturday and Sunday.`;
                    } else if (t.goalType === 'morning_sessions') {
                        t.description = `Complete ${t.goalValue} shooting sessions before 10am.`;
                    }
                }
                // --- Target hits (progress) ---
                if (t.style === 'progress' && t.goalType === 'target_hits_increase' && t.improvement) {
                    t.description = `Hit ${t.improvement} targets.`;
                }
                // --- Progress streak ---
                if (t.style === 'progress' && t.goalType === 'improvement_streak' && t.improvement && t.days) {
                    t.description = `Improve your accuracy on any shot type for ${t.days} days in a row.`;
                }
                // --- Progress sessions ---
                if (t.style === 'progress' && t.goalType === 'improvement_sessions' && t.improvement && t.sessions) {
                    t.description = `Improve your accuracy in at least ${t.sessions} different sessions.`;
                }
                // --- Progress evening ---
                if (t.style === 'progress' && t.goalType === 'improvement_evening' && t.improvement) {
                    t.description = `Improve your overall accuracy by ${t.improvement}%.`;
                }
                // --- Fun/social (default: leave as is) ---
                return t;
            }

            function isPreviousWeeklyRepeat(achievement: any): boolean {
                return previousWeeklyAchievementKeys.has(`id:${achievement.id}`) ||
                    (typeof achievement.title === 'string' && previousWeeklyAchievementKeys.has(`title:${achievement.title}`));
            }

            function chooseTemplate(pool: any[], avoidPreviousWeek: boolean): any | null {
                if (pool.length === 0) return null;
                for (const candidate of pool) {
                    const achievement = substituteTemplate(candidate);
                    if (!avoidPreviousWeek || !isPreviousWeeklyRepeat(achievement)) {
                        return achievement;
                    }
                }
                return avoidPreviousWeek ? null : substituteTemplate(pool[0]);
            }

            let achievements: any[] = [];
            if (test) {
                // In test mode, assign one achievement for every template (skip eligibility logic)
                achievements = templates.map(t => ({
                    ...substituteTemplate(t),
                    completed: false,
                    dateAssigned: Timestamp.fromDate(weekStart),
                    dateCompleted: null,
                    time_frame: 'week',
                    userId,
                }));
            } else {
                // Production: use eligibility logic as before, preferring not
                // to repeat achievements that were assigned in the prior set.
                const eligibleIncludingRepeats = templates.filter(t => allowed.includes(mapDifficulty(t)) && (isPro ? true : t.proLevel !== true));
                let eligible = eligibleIncludingRepeats.filter(t =>
                    !previousWeeklyAchievementKeys.has(`id:${t.id}`) &&
                    !previousWeeklyAchievementKeys.has(`title:${t.title}`)
                );
                if (eligible.length < 4) {
                    eligible = eligibleIncludingRepeats;
                }
                eligible = eligible.sort(() => Math.random() - 0.5);

                // --- Assign a variety of difficulties if possible ---
                const assigned: any[] = [];
                const usedTemplates = new Set();
                const usedShotTypeCombos = new Set();

                // 1. Always include one 'fun' style template if available
                const funTemplates = eligible.filter(t => t.style === 'fun');
                if (funTemplates.length > 0) {
                    const fun = chooseTemplate(funTemplates, true) || chooseTemplate(funTemplates, false);
                    if (!fun) throw new Error('No eligible fun achievement template found');
                    assigned.push(fun);
                    usedTemplates.add(fun.id + '|' + (fun.shotType || 'any'));
                    usedShotTypeCombos.add(fun.style + '|' + (fun.shotType || 'any'));
                }

                // 2. Try to assign templates of different difficulties
                const difficulties = ['Easy', 'Medium', 'Hard', 'Hardest', 'Impossible'];
                const alreadyAssignedDifficulties = new Set(assigned.map(t => t.difficulty));
                const nonFunTemplates = eligible.filter(t => t.style !== 'fun');
                for (const diff of difficulties) {
                    if (assigned.length >= 4) break;
                    const candidates = nonFunTemplates.filter(t => t.difficulty === diff && !alreadyAssignedDifficulties.has(diff));
                    if (candidates.length > 0) {
                        const template = chooseTemplate(candidates, true) || chooseTemplate(candidates, false);
                        if (!template) continue;
                        const comboKey = template.id + '|' + (template.shotType || 'any');
                        if (!usedTemplates.has(comboKey)) {
                            assigned.push(template);
                            usedTemplates.add(comboKey);
                            usedShotTypeCombos.add(template.style + '|' + (template.shotType || 'any'));
                            alreadyAssignedDifficulties.add(diff);
                        }
                    }
                }

                // 3. If not enough, fill with random eligible (excluding fun/social already assigned)
                let fallbackPool = [...nonFunTemplates];
                while (assigned.length < 4 && fallbackPool.length) {
                    const nextTemplate = fallbackPool.pop();
                    const next = substituteTemplate(nextTemplate);
                    const comboKey = next.id + '|' + (next.shotType || 'any');
                    if (!usedTemplates.has(comboKey) && !isPreviousWeeklyRepeat(next)) {
                        assigned.push(next);
                        usedTemplates.add(comboKey);
                        usedShotTypeCombos.add(next.style + '|' + (next.shotType || 'any'));
                    }
                }
                fallbackPool = [...nonFunTemplates];
                while (assigned.length < 4 && fallbackPool.length) {
                    const nextTemplate = fallbackPool.pop();
                    const next = substituteTemplate(nextTemplate);
                    const comboKey = next.id + '|' + (next.shotType || 'any');
                    if (!usedTemplates.has(comboKey)) {
                        assigned.push(next);
                        usedTemplates.add(comboKey);
                        usedShotTypeCombos.add(next.style + '|' + (next.shotType || 'any'));
                    }
                }

                // Format for Firestore: include all template fields
                achievements = assigned.slice(0, 4).map(t => ({
                    ...t,
                    completed: false,
                    dateAssigned: Timestamp.fromDate(weekStart),
                    dateCompleted: null,
                    time_frame: 'week',
                    userId,
                }));
            }
            for (const achievement of achievements) {
                await db.collection('users').doc(userId).collection('achievements').add(achievement);
            }

            await assignmentMetaRef.set({
                weekId,
                status: 'complete',
                assignedAt: Timestamp.fromDate(weekStart),
                updatedAt: Timestamp.now(),
                achievementCount: achievements.length,
            }, { merge: true });

            // Notify the user that their new weekly achievements are ready.
            if (!test && !options?.suppressNotifications && achievements.length > 0) {
                const msg = `Your ${achievements.length} new weekly achievement${achievements.length > 1 ? 's are' : ' is'} ready. Tap to check them out!`;
                try {
                    await db.collection('users').doc(userId).collection('notifications').add({
                        type: 'weekly_achievements_available',
                        from_uid: userId,
                        from_name: '',
                        shots: 0,
                        message: msg,
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                        read: false,
                    });
                } catch (notifErr) {
                    logger.error('Error writing weekly_achievements_available notification:', notifErr);
                }
                try {
                    const fcmToken: string | null = userData.fcm_token ?? null;
                    if (fcmToken) {
                        await sendFcmMessage({
                            message: {
                                token: fcmToken,
                                notification: { title: '🎯 New Weekly Achievements!', body: msg },
                                data: { type: 'weekly_achievements_available' },
                                android: { priority: 'normal' },
                                apns: { payload: { aps: { sound: 'default' } } },
                            },
                        });
                    }
                } catch (fcmErr) {
                    logger.error('Error sending weekly_achievements_available FCM:', fcmErr);
                }
            }
            } catch (userError) {
                failedUserIds.push(userId);
                logger.error(`Error assigning weekly achievements for user ${userId}:`, userError);
                await assignmentMetaRef.set({
                    weekId,
                    status: 'error',
                    updatedAt: Timestamp.now(),
                    error: userError instanceof Error ? userError.message : String(userError),
                }, { merge: true }).catch(() => undefined);
            }
        }
        if (failedUserIds.length > 0) {
            return {
                success: false,
                status: 500,
                message: `Weekly achievement assignment failed for ${failedUserIds.length} user(s).`,
                failedUserIds,
            };
        }
        logger.info('assignWeeklyAchievements executed successfully.');
        let res = { success: true, status: 200, message: 'Weekly achievements assigned successfully.' };
        return res;
    } catch (error) {
        logger.error('Error assigning weekly achievements:', error);
        const errorMessage = typeof error === 'object' && error !== null && 'message' in error ? (error as { message: string }).message : String(error);
        let res = { success: false, status: 500, message: 'assignWeeklyAchievements failed: ' + errorMessage };
        return res;
    }
}

// Callable function: assign weekly achievements for the current authenticated user on demand
async function ensureAuthenticatedPlayerAchievements(req: any) {
    const context = req.auth;
    if (!context || !context.uid) {
        throw new Error('Authentication required');
    }
    const userId = context.uid;
    try {
        // Normal app starts cost one document read after the user's week has
        // been assigned. Legacy/stale users fall through to the full refresh.
        const weekId = getAchievementWeekId(getWeekStartEST());
        const meta = await db.collection('users').doc(userId).collection('meta').doc('achievementWeek').get();
        if (meta.data()?.weekId === weekId &&
            meta.data()?.status === 'complete' &&
            meta.data()?.achievementCount === 4) {
            return { success: true, refreshed: false, message: 'Weekly achievements are current.' };
        }
        const result = await assignAchievements(false, [], { forceUsers: [userId] });
        return { success: result.success, refreshed: result.success, message: result.message };
    } catch (e) {
        const msg = typeof e === 'object' && e !== null && 'message' in e ? (e as { message: string }).message : String(e);
        return { success: false, message: msg };
    }
}

export const ensureCurrentWeeklyAchievements = onCall(ensureAuthenticatedPlayerAchievements);

// Backward-compatible alias used by older app versions.
export const assignPlayerAchievements = onCall(ensureAuthenticatedPlayerAchievements);

// Used only by the checked-in one-time migration script. This is not a Cloud
// Function trigger; it keeps migration assignment behavior identical to prod.
export async function runWeeklyAchievementAssignmentForUsers(userIds: string[]): Promise<any> {
    return assignAchievements(false, [], { forceUsers: userIds, suppressNotifications: true });
}

async function assignAchievement({ userId, isBonusSwap = false, assignedTemplateIds = [], hasBonus = false }: {
    userId: string,
    isBonusSwap?: boolean,
    assignedTemplateIds?: string[],
    hasBonus?: boolean
}): Promise<any> {
    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();
    const userData = userDoc.data() || {};
    const playerAge = userData.age || 18;
    // --- Use summary stats from /users/{userId}/stats/weekly ---
    const statsDoc = await userRef.collection('stats').doc('weekly').get();
    let stats = statsDoc.exists ? statsDoc.data() || {} : {};
    const shotTypes = ['wrist', 'snap', 'slap', 'backhand'];
    const sessionShotCounts: { [key: string]: number[] } = {};
    const sessionAccuracies: { [key: string]: number[] } = {};
    for (const type of shotTypes) {
        sessionShotCounts[type] = (stats.sessions || []).map((s: any) => s.shots?.[type] ?? 0);
        const sessionsWithAccuracy = (stats.sessions || []).filter((s: any) => s.targets_hit && typeof s.targets_hit[type] === 'number');
        sessionAccuracies[type] = sessionsWithAccuracy.map((s: any) => {
            const shots = s.shots?.[type] ?? 0;
            const hits = s.targets_hit?.[type] ?? 0;
            return shots > 0 ? (hits / shots) * 100 : 0;
        });
    }
    const difficultyMap: { [key: string]: string[] } = {
        u7: ['Easy', 'Medium', 'Hard'],
        u9: ['Easy', 'Medium', 'Hard'],
        u11: ['Easy', 'Medium', 'Hard'],
        u13: ['Easy', 'Medium', 'Hard', 'Hardest'],
        u15: ['Easy', 'Medium', 'Hard', 'Hardest'],
        u18: ['Easy', 'Medium', 'Hard', 'Hardest', 'Impossible'],
        adult: ['Easy', 'Medium', 'Hard', 'Hardest', 'Impossible'],
    };
    let ageGroup: string = 'adult';
    if (playerAge < 7) ageGroup = 'u7';
    else if (playerAge < 9) ageGroup = 'u9';
    else if (playerAge < 11) ageGroup = 'u11';
    else if (playerAge < 13) ageGroup = 'u13';
    else if (playerAge < 15) ageGroup = 'u15';
    else if (playerAge < 18) ageGroup = 'u18';
    const allowed: string[] = difficultyMap[ageGroup] || ['Easy'];
    function mapDifficulty(template: any): string {
        let mapped = template.difficulty;
        if (["u7", "u9", "u11"].includes(ageGroup) && (template.difficulty === "Hardest" || template.difficulty === "Impossible")) {
            mapped = "Hard";
        } else if (["u13", "u15"].includes(ageGroup) && template.difficulty === "Impossible") {
            mapped = "Hardest";
        }
        return mapped;
    }
    // --- Skill-based substitutions ---
    const avgAccuracies: { [key: string]: number } = {};
    const avgShotsPerSession: { [key: string]: number } = {};
    for (const type of shotTypes) {
        const accArr = sessionAccuracies[type] || [];
        avgAccuracies[type] = accArr.length ? accArr.reduce((a, b) => a + b, 0) / accArr.length : 0;
        const shotsArr = sessionShotCounts[type] || [];
        avgShotsPerSession[type] = shotsArr.length ? shotsArr.reduce((a, b) => a + b, 0) / shotsArr.length : 0;
    }
    function substituteTemplate(tmpl: any): any {
        // ...existing code for substituteTemplate...
        // (copy from assignAchievements)
        let t = { ...tmpl };
        // --- Find weakest/lagging shot type ---
        let weakestType = null;
        let lowestAcc = Infinity;
        for (const type of Object.keys(avgAccuracies)) {
            if (avgAccuracies[type] < lowestAcc && avgAccuracies[type] > 0) {
                lowestAcc = avgAccuracies[type];
                weakestType = type;
            }
        }
        let laggingType = null;
        let lowestShots = Infinity;
        for (const type of Object.keys(avgShotsPerSession)) {
            if (avgShotsPerSession[type] < lowestShots && avgShotsPerSession[type] > 0) {
                lowestShots = avgShotsPerSession[type];
                laggingType = type;
            }
        }
        // ...existing code for all template substitutions...
        // (copy from assignAchievements)
        // --- Accuracy ---
        if (t.style === 'accuracy' && t.shotType && t.targetAccuracy) {
            if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && weakestType && t.shotType !== weakestType) {
                t.shotType = weakestType;
                t.title = `${weakestType.charAt(0).toUpperCase() + weakestType.slice(1)} Accuracy Focus`;
            }
            if (typeof t.isStreak !== 'boolean') {
                t.isStreak = false;
            }
            let sessionAccuracies: number[] = [];
            if (stats.sessions && Array.isArray(stats.sessions)) {
                for (const s of stats.sessions) {
                    const shots = s.shots?.[t.shotType] ?? 0;
                    const hits = s.targets_hit?.[t.shotType] ?? 0;
                    if (shots > 0) {
                        sessionAccuracies.push((hits / shots) * 100);
                    }
                }
            }
            let avg = sessionAccuracies.length ? sessionAccuracies.reduce((a, b) => a + b, 0) / sessionAccuracies.length : 0;
            let bump = (t.sessions && t.sessions > 1) ? 2.5 : 5.0;
            let reasonableMin = 25;
            let templateDefault = t.targetAccuracy;
            let rawTarget = avg + bump;
            let roundedTarget = Math.round(rawTarget / 2) * 2;
            if (rawTarget < templateDefault) {
                t.targetAccuracy = Math.max(reasonableMin, Math.min(roundedTarget, templateDefault));
            } else {
                t.targetAccuracy = Math.min(Math.max(templateDefault, roundedTarget), 100);
            }
            let sessionPhrase = '';
            if (t.sessions) {
                if (t.isStreak === true) {
                    sessionPhrase = ` in any ${t.sessions} consecutive session${t.sessions > 1 ? 's' : ''}`;
                } else {
                    sessionPhrase = ` in any ${t.sessions} session${t.sessions > 1 ? 's' : ''}`;
                }
            }
            function shotTypeLabel(type: string) {
                if (type === 'backhand') return 'backhands';
                if (type === 'wrist') return 'wrist shots';
                if (type === 'snap') return 'snap shots';
                if (type === 'slap') return 'slap shots';
                if (type === 'all') return 'all shot types';
                if (type === 'any') return '';
                return type;
            }
            let shotTypePhrase = shotTypeLabel(t.shotType);
            if (t.shotType === 'any') {
                t.description = t.isStreak
                    ? `Achieve ${t.targetAccuracy}% accuracy in any${sessionPhrase}.`
                    : `Achieve ${t.targetAccuracy}% accuracy in any${sessionPhrase}.`;
            } else {
                t.description = t.isStreak
                    ? `Achieve ${t.targetAccuracy}% accuracy on ${shotTypePhrase}${sessionPhrase}.`
                    : `Achieve ${t.targetAccuracy}% accuracy on ${shotTypePhrase}${sessionPhrase}.`;
            }
        }
        // ...existing code for other substitutions (quantity, ratio, progress, consistency, etc)...
        // (copy from assignAchievements)
        // --- Quantity ---
        if (t.style === 'quantity' && t.goalValue) {
            if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && laggingType && t.shotType !== laggingType) {
                t.shotType = laggingType;
                t.title = `${laggingType.charAt(0).toUpperCase() + laggingType.slice(1)} Shot Challenge`;
            }
            function shotTypeLabel(type: string) {
                if (type === 'backhand') return 'backhands';
                if (type === 'wrist') return 'wrist shots';
                if (type === 'snap') return 'snap shots';
                if (type === 'slap') return 'slap shots';
                if (type === 'all') return 'all shot types';
                if (type === 'any') return 'shots';
                return type;
            }
            // Personalize count_time using user's average shots per minute per session
            if (t.goalType === 'count_time') {
                let spmSum = 0;
                let spmCount = 0;
                const sess = Array.isArray(stats.sessions) ? stats.sessions : [];
                for (const s of sess) {
                    const duration = typeof s.duration === 'number' ? s.duration : null; // minutes
                    if (!duration || duration <= 0) continue;
                    let totalShots = 0;
                    const shots = s.shots && typeof s.shots === 'object' ? s.shots : {};
                    for (const v of Object.values(shots)) {
                        if (typeof v === 'number') totalShots += v as number;
                    }
                    if (totalShots > 0) {
                        spmSum += totalShots / duration;
                        spmCount += 1;
                    }
                }
                const avgSpm = spmCount > 0 ? spmSum / spmCount : 0;
                if (avgSpm > 0 && typeof t.goalValue === 'number') {
                    const estMinutes = t.goalValue / avgSpm;
                    const bufferFactor = 1.1; // 10% buffer
                    const desired = Math.max(1, Math.ceil(estMinutes * bufferFactor));
                    const defaultLimit = (typeof t.timeLimit === 'number' && t.timeLimit > 0) ? t.timeLimit : 10;
                    t.timeLimit = Math.max(1, Math.min(defaultLimit, desired));
                }
            }
            if (t.goalType === 'count_per_session') {
                t.description = `Take at least ${t.goalValue} ${shotTypeLabel(t.shotType)} for any ${t.sessions} session${t.sessions > 1 ? 's' : ''} in a row.`;
            } else if (t.goalType === 'count_evening') {
                t.description = `Take ${t.goalValue} ${shotTypeLabel(t.shotType)} after 7pm in a single session.`;
            } else if (t.goalType === 'count_time') {
                t.description = `Take ${t.goalValue} ${shotTypeLabel(t.shotType)} in under ${t.timeLimit || 10} minute${(t.timeLimit || 10) > 1 ? 's' : ''} in a single session.`;
            } else if (t.shotType === 'all') {
                t.description = `Take at least ${t.goalValue} of each shot type (wrist, snap, backhand, slap) this week.`;
            } else if (t.shotType === 'any') {
                t.description = `Take ${t.goalValue} shots (any type) this week.`;
            } else {
                t.description = `Take ${t.goalValue} ${shotTypeLabel(t.shotType)} this week.`;
            }
        }
        // ...other substitutions (ratio, progress, consistency, etc) as in assignAchievements...
        // --- Ratio ---
        if (t.style === 'ratio' && t.goalValue && t.secondaryValue) {
            function shotTypeLabel(type: string, count: number) {
                if (type === 'backhand') return count === 1 ? 'backhand' : 'backhands';
                if (type === 'wrist') return count === 1 ? 'wrist shot' : 'wrist shots';
                if (type === 'snap') return count === 1 ? 'snap shot' : 'snap shots';
                if (type === 'slap') return count === 1 ? 'slap shot' : 'slap shots';
                if (type === 'all') return 'all shot types';
                if (type === 'any') return count === 1 ? 'shot' : 'shots';
                return count === 1 ? type : type + 's';
            }
            const descPrimary = t.shotType || t.primaryType || '';
            const descSecondary = t.shotTypeComparison || t.secondaryType || '';
            const primaryLabel = shotTypeLabel(descPrimary, t.goalValue);
            const secondaryLabel = shotTypeLabel(descSecondary, t.secondaryValue);
            t.description = `Take ${t.goalValue} ${primaryLabel} for every ${t.secondaryValue} ${secondaryLabel}.`;
        }
        // --- Progress ---
        if (t.style === 'progress' && t.shotType && t.improvement) {
            if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && weakestType && t.shotType !== weakestType) {
                t.shotType = weakestType;
                t.title = `${weakestType.charAt(0).toUpperCase() + weakestType.slice(1)} Progress`;
            }
            let avg = avgAccuracies[t.shotType] || 0;
            let bump = t.improvement;
            if (avg > 0 && avg < 40) {
                bump = Math.max(2, Math.round((40 - avg) / 4));
            } else if (avg >= 40 && avg < 60) {
                bump = Math.max(t.improvement, 3);
            } else if (avg >= 60) {
                bump = Math.max(t.improvement, 2);
            }
            t.improvement = bump;
            t.description = t.goalType === 'improvement_variety'
                ? `Improve your accuracy by at least ${bump}% on all shot types.`
                : `Improve your ${t.shotType} accuracy by ${bump}%. Progress counts, even if it takes a few tries!`;
        }
        // --- Consistency ---
        if (t.style === 'consistency' && t.goalType && t.goalValue) {
            if (["wrist", "snap", "backhand", "slap"].includes(t.shotType) && laggingType && t.shotType !== laggingType) {
                t.shotType = laggingType;
                t.title = `${laggingType.charAt(0).toUpperCase() + laggingType.slice(1)} Consistency`;
            }
            let avgSessions = stats.sessions ? stats.sessions.length : 0;
            if (t.goalType === 'streak') {
                if (avgSessions >= 5) {
                    t.goalValue = Math.max(t.goalValue, 5);
                } else if (avgSessions >= 3) {
                    t.goalValue = Math.max(t.goalValue, 3);
                }
                t.description = `Complete a ${t.goalValue} day shooting streak.`;
            } else if (t.goalType === 'sessions') {
                if (avgSessions > 0) {
                    t.goalValue = Math.max(t.goalValue, Math.ceil(avgSessions * 1.2));
                }
                t.description = `Complete ${t.goalValue} shooting sessions this week.`;
            } else if (t.goalType === 'early_sessions') {
                t.description = `Complete a shooting session before 7am ${t.goalValue} time${t.goalValue > 1 ? 's' : ''}.`;
            } else if (t.goalType === 'double_sessions') {
                t.description = `Complete two shooting sessions in one day, ${t.goalValue} time${t.goalValue > 1 ? 's' : ''}.`;
            } else if (t.goalType === 'weekend_sessions') {
                t.description = `Complete a session on both Saturday and Sunday.`;
            } else if (t.goalType === 'morning_sessions') {
                t.description = `Complete ${t.goalValue} shooting sessions before 10am.`;
            }
        }
        if (t.style === 'progress' && t.goalType === 'target_hits_increase' && t.improvement) {
            t.description = `Hit ${t.improvement} targets.`;
        }
        if (t.style === 'progress' && t.goalType === 'improvement_streak' && t.improvement && t.days) {
            t.description = `Improve your accuracy on any shot type for ${t.days} days in a row.`;
        }
        if (t.style === 'progress' && t.goalType === 'improvement_sessions' && t.improvement && t.sessions) {
            t.description = `Improve your accuracy in at least ${t.sessions} different sessions.`;
        }
        if (t.style === 'progress' && t.goalType === 'improvement_evening' && t.improvement) {
            t.description = `Improve your overall accuracy by ${t.improvement}%.`;
        }
        return t;
    }
    // --- Eligibility logic ---
    let eligible: any[];
    if (isBonusSwap) {
        eligible = templates.filter((t: any) => allowed.includes(mapDifficulty(t)) && t.isBonus === true && !assignedTemplateIds.includes(t.id));
    } else {
        eligible = templates.filter((t: any) => allowed.includes(mapDifficulty(t)) && (!hasBonus ? true : t.isBonus !== true) && !assignedTemplateIds.includes(t.id));
    }
    eligible = eligible.sort(() => Math.random() - 0.5);
    if (eligible.length === 0) {
        return { success: false, message: 'No eligible achievements to assign.' };
    }
    // Pick one eligible achievement
    const chosen = substituteTemplate(eligible[0]);
    const achievement = {
        ...chosen,
        completed: false,
        dateAssigned: admin.firestore.Timestamp.now(),
        dateCompleted: null,
        time_frame: 'week',
        userId,
    };
    await userRef.collection('achievements').add(achievement);
    return { success: true, achievement };
}

// Progressive swap delays in milliseconds (after 3 free swaps)
const SWAP_DELAYS = [0, 0, 0, 60_000, 180_000, 300_000, 600_000, 1_200_000, 86_400_000]; // 0,0,0,1m,3m,5m,10m,20m,1d

// Callable function: swapAchievement
export const swapAchievement = onCall(async (req) => {
    // Auth required
    const context = req.auth;
    if (!context || !context.uid) {
        throw new Error('Authentication required');
    }
    const userId = context.uid;
    const { achievementId } = req.data || {};
    if (!achievementId) {
        throw new Error('Missing achievementId');
    }
    const userRef = db.collection('users').doc(userId);
    const achievementsRef = userRef.collection('achievements');
    const swapMetaRef = userRef.collection('meta').doc('achievementSwaps');

    // Get swap meta (swapCount, lastSwap)
    let swapMeta = (await swapMetaRef.get()).data() || {};
    let swapCount = swapMeta.swapCount || 0;
    let lastSwap = swapMeta.lastSwap ? swapMeta.lastSwap.toDate ? swapMeta.lastSwap.toDate() : new Date(swapMeta.lastSwap) : null;
    let now = new Date();
    // Determine required delay
    let delayMs = SWAP_DELAYS[Math.min(swapCount, SWAP_DELAYS.length - 1)];
    let nextAvailable = lastSwap ? new Date(lastSwap.getTime() + delayMs) : now;
    if (lastSwap && now < nextAvailable) {
        return { success: false, message: `Next swap available at ${nextAvailable.toISOString()}`, nextAvailable: nextAvailable.toISOString(), swapCount };
    }

    // Get the achievement to swap
    const achDoc = await achievementsRef.doc(achievementId).get();
    if (!achDoc.exists) {
        return { success: false, message: 'Achievement not found' };
    }

    const ach = achDoc.data();
    if (!ach) {
        return { success: false, message: 'Achievement data not found' };
    }
    if (ach.completed) {
        return { success: false, message: 'Cannot swap a completed achievement' };
    }


    // Remove the old achievement
    await achievementsRef.doc(achievementId).delete();

    // Get current achievements and bonus state
    const currentAchievementsSnap = await achievementsRef.get();
    const currentAchievements = currentAchievementsSnap.docs.map(doc => doc.data());
    const hasBonus = currentAchievements.some(a => a.isBonus === true);
    const assignedTemplateIds = currentAchievements.map((a: any) => a.id);

    // Use the new assignAchievement function for assignment
    const assignResult = await assignAchievement({
        userId,
        isBonusSwap: ach.isBonus === true,
        assignedTemplateIds,
        hasBonus
    });
    if (!assignResult.success) {
        return { success: false, message: assignResult.message || 'No eligible achievements to assign.' };
    }
    const achievement = assignResult.achievement;
    // Update swap meta
    await swapMetaRef.set({
        swapCount: swapCount + 1,
        lastSwap: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    // Calculate next delay
    const nextDelayMs = SWAP_DELAYS[Math.min(swapCount + 1, SWAP_DELAYS.length - 1)];
    const nextSwapTime = new Date(now.getTime() + nextDelayMs);
    return {
        success: true,
        newAchievement: achievement,
        swapCount: swapCount + 1,
        nextAvailable: nextSwapTime.toISOString(),
    };
});

// ── Practice Reminders ─────────────────────────────────────────────────────────
// Runs daily at 11am ET. Finds users who have opted in to practice reminders
// and haven't logged any session in the past 48 hours, then sends them an FCM push.
export const sendPracticeReminders = onSchedule(
    { schedule: '0 11 * * *', timeZone: 'America/New_York', timeoutSeconds: 300 },
    async (_event) => {
        const db = getFirestore();
        const messaging = admin.messaging();

        const cutoff = Timestamp.fromDate(new Date(Date.now() - 48 * 60 * 60 * 1000));

        // Fetch all users with practice_reminders == true and an fcmToken
        const usersSnap = await db.collection('users')
            .where('practice_reminders', '==', true)
            .get();

        logger.info(`Practice reminders: checking ${usersSnap.size} opted-in users`);

        const reminderCooloff = Timestamp.fromDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));

        const tasks = usersSnap.docs.map(async (userDoc) => {
            const data = userDoc.data();
            const token: string | undefined = data['fcm_token'];
            if (!token) return;

            const uid = userDoc.id;

            // Skip if a reminder was already sent within the past 7 days
            const lastReminder: Timestamp | undefined = data['last_practice_reminder'];
            if (lastReminder && lastReminder.toMillis() >= reminderCooloff.toMillis()) return;

            // Check if the user has any session newer than 48h
            const itersSnap = await db.collection('iterations')
                .doc(uid)
                .collection('iterations')
                .where('complete', '==', false)
                .limit(1)
                .get();

            if (itersSnap.empty) return; // no active iteration yet

            const iterDoc = itersSnap.docs[0];
            const sessionsSnap = await iterDoc.ref.collection('sessions')
                .where('date', '>=', cutoff)
                .limit(1)
                .get();

            if (!sessionsSnap.empty) return; // practised recently - no reminder needed

            try {
                await messaging.send({
                    token,
                    notification: {
                        title: "Grab your stick! 🏒",
                        body: "You haven't practised in 2 days. Keep your streak alive!",
                    },
                    data: { type: 'practice_reminder' },
                    apns: { payload: { aps: { badge: 1, sound: 'default' } } },
                    android: { priority: 'normal' },
                });
                // Record the time this reminder was sent so we don't send again for 7 days
                await db.collection('users').doc(uid).update({
                    last_practice_reminder: Timestamp.now(),
                });
                logger.info(`Practice reminder sent to user ${uid}`);
            } catch (err: any) {
                logger.warn(`Failed to send reminder to ${uid}: ${err?.message ?? err}`);
            }
        });

        await Promise.allSettled(tasks);
        logger.info('Practice reminders complete.');
    }
);

// ── Recalculate Iteration Totals ─────────────────────────────────────────────
// Callable function: recalculates iteration totals (and shot breakdowns) for the
// authenticated user from all underlying session documents. Supports sessions
// with or without granular 'shots' subcollections.
export const recalculateIterationTotals = onCall(async (req) => {
    const context = req.auth;
    if (!context || !context.uid) {
        throw new HttpsError('unauthenticated', 'Authentication required to recalculate iteration totals.');
    }

    const userId = context.uid;
    const itersSnap = await db.collection('iterations').doc(userId).collection('iterations').get();

    if (itersSnap.empty) {
        return { success: true, updatedIterations: 0 };
    }

    let batch = db.batch();
    let opCount = 0;
    const commitBatchIfFull = async () => {
        if (opCount >= 450) {
            await batch.commit();
            batch = db.batch();
            opCount = 0;
        }
    };

    let updatedCount = 0;

    for (const iterDoc of itersSnap.docs) {
        const iterData = iterDoc.data() || {};
        const sessionsSnap = await iterDoc.ref.collection('sessions').get();

        let iTotal = 0;
        let totalWrist = 0;
        let totalSnap = 0;
        let totalSlap = 0;
        let totalBackhand = 0;
        let iDuration = 0;

        for (const sDoc of sessionsSnap.docs) {
            const sData = sDoc.data() || {};
            iDuration += (typeof sData.duration === 'number' ? sData.duration : 0);

            const shotsSnap = await sDoc.ref.collection('shots').get();
            if (!shotsSnap.empty) {
                let sessionTotal = 0;
                let sessionWrist = 0;
                let sessionSnap = 0;
                let sessionSlap = 0;
                let sessionBackhand = 0;

                for (const shotDoc of shotsSnap.docs) {
                    const shotData = shotDoc.data() || {};
                    const count = typeof shotData.count === 'number' ? shotData.count : 0;
                    const type = shotData.type;
                    sessionTotal += count;

                    switch (type) {
                        case 'wrist': sessionWrist += count; break;
                        case 'snap': sessionSnap += count; break;
                        case 'slap': sessionSlap += count; break;
                        case 'backhand': sessionBackhand += count; break;
                    }
                }

                if (
                    sessionTotal !== sData.total ||
                    sessionWrist !== sData.total_wrist ||
                    sessionSnap !== sData.total_snap ||
                    sessionSlap !== sData.total_slap ||
                    sessionBackhand !== sData.total_backhand
                ) {
                    batch.update(sDoc.ref, {
                        total: sessionTotal,
                        total_wrist: sessionWrist,
                        total_snap: sessionSnap,
                        total_slap: sessionSlap,
                        total_backhand: sessionBackhand,
                    });
                    opCount++;
                    await commitBatchIfFull();
                }

                iTotal += sessionTotal;
                totalWrist += sessionWrist;
                totalSnap += sessionSnap;
                totalSlap += sessionSlap;
                totalBackhand += sessionBackhand;
            } else {
                // Fall back to shot totals stored directly on the session doc
                const sessionTotal = typeof sData.total === 'number' ? sData.total : 0;
                const sessionWrist = typeof sData.total_wrist === 'number' ? sData.total_wrist : 0;
                const sessionSnap = typeof sData.total_snap === 'number' ? sData.total_snap : 0;
                const sessionSlap = typeof sData.total_slap === 'number' ? sData.total_slap : 0;
                const sessionBackhand = typeof sData.total_backhand === 'number' ? sData.total_backhand : 0;

                iTotal += sessionTotal;
                totalWrist += sessionWrist;
                totalSnap += sessionSnap;
                totalSlap += sessionSlap;
                totalBackhand += sessionBackhand;
            }
        }

        const iterUpdate: Record<string, any> = {
            total: iTotal,
            total_wrist: totalWrist,
            total_snap: totalSnap,
            total_slap: totalSlap,
            total_backhand: totalBackhand,
            total_duration: iDuration,
            updated_at: admin.firestore.FieldValue.serverTimestamp(),
        };

        if (iTotal >= 10000 && !iterData.complete) {
            iterUpdate.complete = true;
            if (!iterData.end_date) {
                iterUpdate.end_date = admin.firestore.FieldValue.serverTimestamp();
            }
        }

        batch.update(iterDoc.ref, iterUpdate);
        opCount++;
        updatedCount++;
        await commitBatchIfFull();
    }

    if (opCount > 0) {
        await batch.commit();
    }

    return { success: true, updatedIterations: updatedCount };
});

// ─────────────────────────────────────────────────────────────────────────────
// WebM → MP4 transcoding
//
// iOS's VideoToolbox hardware VP9 decoder (required for smooth WebM) is only
// reliable on macOS 11+. On iOS the fvp library falls back to FFmpeg software
// decoding, causing choppy playback and thermal throttling.  By storing an
// H.264 MP4 alongside each WebM we let iOS use its native hardware decoder
// while Android/web continue to use the efficient WebM.
//
// Storage layout:
//   original : gs://…/challenges/step_1/video.webm
//   transcoded: gs://…/challenges/step_1/video.mp4  (made publicly readable)
//
// The Flutter app (utility.dart: resolveVideoUrl) swaps .webm → the public
// MP4 URL on iOS only.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Shared helper – downloads a WebM from Storage, transcodes to H.264 MP4,
 * uploads the result, and makes it publicly readable.
 * Returns the public MP4 URL, or null if the MP4 already existed.
 */
async function transcodeWebmFile(
    bucketName: string,
    webmPath: string
): Promise<string | null> {
    const bucket = admin.storage().bucket(bucketName);
    const mp4Path = webmPath.replace(/\.webm$/i, '.mp4');

    // Idempotency: skip if MP4 already exists
    const [mp4Exists] = await bucket.file(mp4Path).exists();
    if (mp4Exists) {
        logger.info(`MP4 already exists, skipping: ${mp4Path}`);
        return null;
    }

    const baseName = path.basename(webmPath, '.webm');
    const tempWebm = path.join(os.tmpdir(), `${baseName}_${Date.now()}.webm`);
    const tempMp4 = path.join(os.tmpdir(), `${baseName}_${Date.now()}.mp4`);

    try {
        // Download
        logger.info(`Downloading ${webmPath}`);
        await bucket.file(webmPath).download({ destination: tempWebm });

        // Transcode: libx264 fast preset, CRF 22, AAC audio, faststart for
        // progressive streaming, copy subtitles/data streams if present.
        logger.info(`Transcoding to MP4…`);
        await execFileAsync(ffmpegStatic, [
            '-y',
            '-i', tempWebm,
            '-c:v', 'libx264',
            '-preset', 'fast',
            '-crf', '22',
            '-c:a', 'aac',
            '-movflags', '+faststart',
            tempMp4,
        ]);

        // Upload MP4
        logger.info(`Uploading ${mp4Path}`);
        await bucket.upload(tempMp4, {
            destination: mp4Path,
            metadata: {
                contentType: 'video/mp4',
                cacheControl: 'public, max-age=31536000',
            },
        });

        // Make publicly readable – this lets the Flutter app build a
        // deterministic URL without needing a signed-URL or Firestore lookup.
        await bucket.file(mp4Path).makePublic();

        const publicUrl =
            `https://storage.googleapis.com/${bucketName}/${mp4Path.split('/').map(encodeURIComponent).join('/')}`;
        logger.info(`Transcoded successfully → ${publicUrl}`);
        return publicUrl;
    } finally {
        // Clean up temp files regardless of success/failure
        for (const f of [tempWebm, tempMp4]) {
            if (fs.existsSync(f)) fs.unlinkSync(f);
        }
    }
}

/**
 * Storage trigger: automatically transcodes every newly uploaded .webm file
 * to H.264 MP4. Runs with generous memory/CPU to handle large video files.
 */
export const transcodeWebmToMp4 = onObjectFinalized(
    {
        memory: '4GiB',
        cpu: 2,
        timeoutSeconds: 540,
    },
    async (event) => {
        const filePath = event.data.name ?? '';
        const contentType = event.data.contentType ?? '';
        const bucketName = event.data.bucket;

        if (!filePath.endsWith('.webm') && !contentType.includes('webm')) return;

        await transcodeWebmFile(bucketName, filePath);
    }
);

/**
 * HTTP endpoint (admin-key protected) that iterates all existing .webm files
 * in the default storage bucket and transcodes any that don't yet have an MP4
 * counterpart.  Call this once after deploying to backfill existing content.
 *
 * Optional query param: ?limit=N (default 20) to process N files per call.
 * Re-call until the response shows { remaining: 0 }.
 */
export const migrateWebmFiles = onRequest(
    {
        memory: '4GiB',
        cpu: 2,
        timeoutSeconds: 540,
        secrets: [ADMIN_KEY_SECRET],
    },
    async (req, res) => {
        if (!requireAdminKey(req, res)) return;

        const limit = Math.min(parseInt((req.query.limit as string) ?? '20', 10), 50);
        const bucket = admin.storage().bucket('ten-thousand-puck-challenge.appspot.com');
        const bucketName = bucket.name;

        const [allFiles] = await bucket.getFiles();
        const webmFiles = allFiles.filter((f) => f.name.endsWith('.webm'));

        // Determine which still need transcoding
        const todo: string[] = [];
        for (const f of webmFiles) {
            const mp4Path = f.name.replace(/\.webm$/i, '.mp4');
            const [exists] = await bucket.file(mp4Path).exists();
            if (!exists) todo.push(f.name);
        }

        const batch = todo.slice(0, limit);
        const results: Record<string, string> = {};

        for (const webmPath of batch) {
            try {
                const url = await transcodeWebmFile(bucketName, webmPath);
                results[webmPath] = url ?? 'already_existed';
            } catch (err: any) {
                results[webmPath] = `error: ${err?.message ?? err}`;
                logger.error(`Failed to transcode ${webmPath}:`, err);
            }
        }

        res.json({
            processed: batch.length,
            remaining: todo.length - batch.length,
            results,
        });
    }
);
