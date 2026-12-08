import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getFirestore, Timestamp, type DocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import type { VerifiedSession } from "../auth/session.ts";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { hasPlaylistScopes, refreshSpotifyTokens, SpotifyPlaylistError, type SpotifyConfig, type SpotifyGrant } from "./client.ts";

const attemptLifetimeMs = 10 * 60 * 1_000;
const tokenRefreshMarginMs = 30_000;

export type SpotifyPlaylistAccess = Pick<SpotifyGrant, "accountId" | "accessToken"> & { connectionId: string };

function readPlaylistGrant(record: DocumentSnapshot): SpotifyGrant & { connectionId: string } {
  const data = record.data();
  if (typeof data?.accountId !== "string" || !data.accountId ||
      typeof data.connectionId !== "string" || !data.connectionId ||
      typeof data.accessToken !== "string" || !data.accessToken ||
      typeof data.refreshToken !== "string" || !data.refreshToken ||
      !(data.accessTokenExpiresAt instanceof Timestamp) || !hasPlaylistScopes(data.scopes)) {
    throw new SpotifyPlaylistError("spotify_reconnect_required");
  }

  return {
    accountId: data.accountId,
    connectionId: data.connectionId,
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    accessTokenExpiresAt: data.accessTokenExpiresAt.toMillis(),
    scopes: data.scopes,
  };
}

export class SpotifyConnectionError extends Error {
  readonly code: "sign_in_required" | "host_approval_required" | "invalid_attempt";

  constructor(code: SpotifyConnectionError["code"]) {
    super(code);
    this.code = code;
  }
}

function digestState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export class SpotifyConnections {
  private readonly db;

  constructor(db = getFirestore(getFirebaseAdminApp())) {
    this.db = db;
  }

  async requireHost(transaction: Transaction, { uid, sessionKey }: VerifiedSession) {
    const [session, host] = await transaction.getAll(
      this.db.collection("authSessions").doc(sessionKey),
      this.db.collection("hostAccounts").doc(uid),
    );
    const expiry: unknown = session.get("expiresAt");
    if (!(expiry instanceof Timestamp) || expiry.toMillis() <= Date.now()) {
      throw new SpotifyConnectionError("sign_in_required");
    }
    if (!host.exists) throw new SpotifyConnectionError("host_approval_required");
  }

  async assertPlaylistAccessCurrent(
    transaction: Transaction,
    uid: string,
    { accountId, connectionId }: SpotifyPlaylistAccess,
  ): Promise<void> {
    const [record] = await transaction.getAll(this.db.collection("spotifyConnections").doc(uid), {
      fieldMask: ["accountId", "connectionId"],
    });
    if (record.get("connectionId") !== connectionId || record.get("accountId") !== accountId) {
      throw new SpotifyPlaylistError("spotify_unavailable");
    }
  }

  async isConnected(session: VerifiedSession): Promise<boolean> {
    const connection = this.db.collection("spotifyConnections").doc(session.uid);
    return this.db.runTransaction(async (transaction) => {
      await this.requireHost(transaction, session);
      const [record] = await transaction.getAll(connection, { fieldMask: ["connectedAt"] });
      return record.exists;
    }, { readOnly: true });
  }

  async getPlaylistAccess(
    session: VerifiedSession,
    config: SpotifyConfig,
    send: typeof fetch = fetch,
  ): Promise<SpotifyPlaylistAccess> {
    const connection = this.db.collection("spotifyConnections").doc(session.uid);
    const record = await this.db.runTransaction(async (transaction) => {
      await this.requireHost(transaction, session);
      return transaction.get(connection);
    }, { readOnly: true });
    const grant = readPlaylistGrant(record);
    const { accountId, connectionId, accessToken } = grant;
    if (grant.accessTokenExpiresAt > Date.now() + tokenRefreshMarginMs) {
      return { accountId, connectionId, accessToken };
    }

    // A refresh can run during another refresh or reconnect. Only update the
    // record we read, and reuse a newer token for the same authorization.
    const refreshed = await refreshSpotifyTokens(config, grant, send).catch((error: unknown) => {
      if (error instanceof SpotifyPlaylistError && error.code === "spotify_reconnect_required") return error;
      throw error;
    });
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      await this.requireHost(transaction, session);
      const current = await transaction.get(connection);
      const currentGrant = readPlaylistGrant(current);
      if (currentGrant.connectionId !== connectionId) throw new SpotifyPlaylistError("spotify_unavailable");
      if (!record.updateTime || !current.updateTime?.isEqual(record.updateTime)) {
        if (currentGrant.accessTokenExpiresAt <= Date.now()) throw new SpotifyPlaylistError("spotify_unavailable");
        return { accountId, connectionId, accessToken: currentGrant.accessToken };
      }
      if (refreshed instanceof SpotifyPlaylistError) throw refreshed;
      transaction.update(connection, {
        ...refreshed,
        accessTokenExpiresAt: Timestamp.fromMillis(refreshed.accessTokenExpiresAt),
      });
      return { accountId, connectionId, accessToken: refreshed.accessToken };
    });
  }

  async begin(session: VerifiedSession): Promise<string> {
    const state = randomBytes(32).toString("base64url");
    const attempt = this.db.collection("spotifyAuthorizationAttempts").doc(session.uid);

    await runFirestoreWriteTransaction(this.db, async (transaction) => {
      await this.requireHost(transaction, session);
      transaction.set(attempt, {
        stateHash: digestState(state),
        sessionKey: session.sessionKey,
        expiresAt: Timestamp.fromMillis(Date.now() + attemptLifetimeMs),
        claimed: false,
      });
    });

    return state;
  }

  async complete(
    session: VerifiedSession,
    state: string,
    redeem: (() => Promise<SpotifyGrant>) | null,
  ): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new SpotifyConnectionError("invalid_attempt");
    const stateHash = digestState(state);
    const attempt = this.db.collection("spotifyAuthorizationAttempts").doc(session.uid);
    const connection = this.db.collection("spotifyConnections").doc(session.uid);

    const requireAttempt = async (transaction: Transaction, claimed: boolean) => {
      await this.requireHost(transaction, session);
      const record = await transaction.get(attempt);
      const expiry: unknown = record.get("expiresAt");
      if (record.get("stateHash") !== stateHash || record.get("sessionKey") !== session.sessionKey ||
          record.get("claimed") !== claimed || !(expiry instanceof Timestamp) || expiry.toMillis() <= Date.now()) {
        throw new SpotifyConnectionError("invalid_attempt");
      }
    };

    await runFirestoreWriteTransaction(this.db, async (transaction) => {
      await requireAttempt(transaction, false);
      if (redeem) {
        transaction.update(attempt, { claimed: true });
      } else {
        transaction.delete(attempt);
      }
    });

    if (!redeem) return;

    // Only the callback that claims this attempt exchanges the code. Spotify I/O
    // stays outside Firestore's retryable transactions.
    const grant = await redeem();
    const connectionId = randomUUID();
    await runFirestoreWriteTransaction(this.db, async (transaction) => {
      await requireAttempt(transaction, true);
      transaction.set(connection, {
        ...grant,
        connectionId,
        accessTokenExpiresAt: Timestamp.fromMillis(grant.accessTokenExpiresAt),
        connectedAt: Timestamp.now(),
      });
      transaction.delete(attempt);
    });
  }
}
