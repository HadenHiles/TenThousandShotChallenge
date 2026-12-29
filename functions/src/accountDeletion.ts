import { FieldValue, Firestore, CollectionReference, DocumentReference } from "firebase-admin/firestore";

/** The part of a Cloud Storage bucket the cleanup needs. */
export interface DeletableBucket {
    deleteFiles(options: { prefix: string }): Promise<unknown>;
}

const CHUNK = 400;

/**
 * Returns the refs that exist out of `parent/{otherUid}/{sub}/{uid}`, for every
 * other user. Covers one-way relationships that the deleted user's own lists
 * don't mention.
 */
async function findReciprocalDocs(db: Firestore, parent: string, sub: string, uid: string): Promise<DocumentReference[]> {
    const owners = await db.collection(parent).listDocuments();
    const candidates = owners.filter((o) => o.id !== uid).map((o) => o.collection(sub).doc(uid));
    const found: DocumentReference[] = [];
    for (let i = 0; i < candidates.length; i += CHUNK) {
        const snaps = await db.getAll(...candidates.slice(i, i + CHUNK));
        found.push(...snaps.filter((s) => s.exists).map((s) => s.ref));
    }
    return found;
}

async function deleteRefs(db: Firestore, refs: DocumentReference[]): Promise<void> {
    for (let i = 0; i < refs.length; i += CHUNK) {
        const batch = db.batch();
        refs.slice(i, i + CHUNK).forEach((ref) => batch.delete(ref));
        await batch.commit();
    }
}

async function deleteMatches(db: Firestore, collection: CollectionReference, field: string, value: string): Promise<void> {
    const snap = await collection.where(field, "==", value).get();
    await deleteRefs(db, snap.docs.map((d) => d.ref));
}

/**
 * Removes the user from one team. An owned team passes to the first remaining
 * member who still has a profile; with no such member it is disbanded.
 */
async function leaveTeam(db: Firestore, teamRef: DocumentReference, uid: string): Promise<void> {
    const disbanded = await db.runTransaction(async (tx) => {
        const team = (await tx.get(teamRef)).data();
        if (!team) return true;
        const players: string[] = (team.players ?? []).filter((p: string) => p !== uid);
        if (team.owner_id !== uid) {
            tx.update(teamRef, { players: FieldValue.arrayRemove(uid) });
            return false;
        }
        const profiles = players.length ? await tx.getAll(...players.map((p) => db.collection("users").doc(p))) : [];
        const heir = profiles.find((p) => p.exists);
        if (heir) {
            tx.update(teamRef, { owner_id: heir.id, players });
            return false;
        }
        return true;
    });
    if (!disbanded) return;

    // References are cleared before the team goes, so a retry can still find it.
    const users = db.collection("users");
    const [multi, legacy] = await Promise.all([
        users.where("team_ids", "array-contains", teamRef.id).get(),
        users.where("team_id", "==", teamRef.id).get(),
    ]);
    for (const doc of multi.docs) {
        await doc.ref.update({ team_ids: FieldValue.arrayRemove(teamRef.id) });
    }
    for (const doc of legacy.docs) {
        const next = (doc.get("team_ids") ?? []).find((id: string) => id !== teamRef.id);
        await doc.ref.update({ team_id: next ?? null });
    }
    await deleteMatches(db, db.collection("team_badge_awards"), "team_id", teamRef.id);
    await teamRef.delete();
}

/**
 * Deletes everything belonging to or referencing a deleted account. Safe to run
 * again after a partial failure.
 */
export async function cleanupDeletedUser(db: Firestore, bucket: DeletableBucket, uid: string): Promise<void> {
    if (!uid || uid.includes("/")) throw new Error(`Invalid uid: ${uid}`);
    const userRef = db.collection("users").doc(uid);

    // The profile goes first: session triggers skip users without one, so
    // deleting history below doesn't recreate their stats.
    await userRef.delete();

    const teams = db.collection("teams");
    const [memberOf, owned] = await Promise.all([
        teams.where("players", "array-contains", uid).get(),
        teams.where("owner_id", "==", uid).get(),
    ]);
    const teamRefs = new Map([...memberOf.docs, ...owned.docs].map((d) => [d.id, d.ref]));
    for (const ref of teamRefs.values()) {
        await leaveTeam(db, ref, uid);
    }

    for (const [parent, sub] of [["teammates", "teammates"], ["invites", "invites"], ["users", "friend_subscriptions"]]) {
        await deleteRefs(db, await findReciprocalDocs(db, parent, sub, uid));
    }

    await deleteMatches(db, db.collection("team_badge_awards"), "player_id", uid);
    const given = await db.collection("team_badge_awards").where("awarded_by", "==", uid).get();
    for (const award of given.docs) {
        await award.ref.update({ awarded_by: FieldValue.delete() });
    }

    const notifications = await db.collectionGroup("notifications").where("from_uid", "==", uid).get();
    await deleteRefs(db, notifications.docs.map((d) => d.ref));

    for (const root of ["iterations", "teammates", "invites", "users"]) {
        await db.recursiveDelete(db.collection(root).doc(uid));
    }

    await bucket.deleteFiles({ prefix: `avatars/${uid}/` });
    await bucket.deleteFiles({ prefix: `sessions/${uid}/` });
}
