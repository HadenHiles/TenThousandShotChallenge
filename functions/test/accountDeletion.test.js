// Run with: npm run test:emulator
const { test } = require("node:test");
const assert = require("node:assert");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { cleanupDeletedUser } = require("../lib/accountDeletion");

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Refusing to run without the Firestore emulator.");

initializeApp({ projectId: "demo-account-deletion" });
const db = getFirestore();

const removed = [
    "users/gone",
    "users/gone/stats/weekly",
    "users/gone/challenger_road_attempts/a/challenge_sessions/s",
    "iterations/gone/iterations/i/sessions/s/shots/x",
    "teammates/gone/teammates/friend",
    "teammates/friend/teammates/gone",
    "teammates/oneway/teammates/gone",
    "invites/gone/invites/friend",
    "invites/friend/invites/gone",
    "users/friend/friend_subscriptions/gone",
    "users/friend/notifications/fromGone",
    "team_badge_awards/toGone",
    "team_badge_awards/solo",
    "teams/solo",
];
const kept = [
    "iterations/friend/iterations/i/sessions/s",
    "teammates/friend/teammates/other",
    "users/friend/notifications/fromOther",
    "users/other",
];

test("removes the account everywhere, preserves others, and can be retried", async () => {
    for (const path of [...removed, ...kept]) await db.doc(path).set({ from_uid: "other" });
    await db.doc("users/friend/notifications/fromGone").set({ from_uid: "gone" });
    await db.doc("users/friend").set({ team_ids: ["shared", "solo"], team_id: "solo" });
    await db.doc("teams/shared").set({ owner_id: "friend", players: ["friend", "gone"] });
    await db.doc("teams/owned").set({ owner_id: "gone", players: ["gone", "ghost", "friend"] });
    await db.doc("teams/solo").set({ owner_id: "gone", players: ["gone"] });
    await db.doc("team_badge_awards/toGone").set({ team_id: "shared", player_id: "gone" });
    await db.doc("team_badge_awards/solo").set({ team_id: "solo" });
    await db.doc("team_badge_awards/byGone").set({ team_id: "owned", player_id: "friend", awarded_by: "gone" });

    const prefixes = [];
    const failingBucket = { deleteFiles: async () => { throw new Error("storage down"); } };
    const bucket = { deleteFiles: async ({ prefix }) => prefixes.push(prefix) };
    await assert.rejects(cleanupDeletedUser(db, failingBucket, "gone"), /storage down/);
    await cleanupDeletedUser(db, bucket, "gone");

    for (const path of removed) assert.strictEqual((await db.doc(path).get()).exists, false, path);
    for (const path of kept) assert.strictEqual((await db.doc(path).get()).exists, true, path);
    assert.deepStrictEqual((await db.doc("teams/shared").get()).get("players"), ["friend"]);
    const owned = (await db.doc("teams/owned").get()).data();
    assert.strictEqual(owned.owner_id, "friend");
    assert.deepStrictEqual(owned.players, ["ghost", "friend"]);
    const friend = (await db.doc("users/friend").get()).data();
    assert.deepStrictEqual(friend.team_ids, ["shared"]);
    assert.strictEqual(friend.team_id, "shared");
    assert.deepStrictEqual((await db.doc("team_badge_awards/byGone").get()).data(), { team_id: "owned", player_id: "friend" });
    assert.deepStrictEqual(prefixes, ["avatars/gone/", "sessions/gone/"]);
});
