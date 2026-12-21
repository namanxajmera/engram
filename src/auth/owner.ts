import { DurableObject } from "cloudflare:workers";

const SETUP_FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_SETUP_FAILURES = 10; // across all callers, so rotating IPs does not help an attacker

export type StoredPasskey = { id: string; publicKey: Uint8Array; counter: number; transports?: string[] };

/** The owner's passkeys and pending WebAuthn challenges. One instance, strongly consistent. */
export class OwnerAuth extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS challenges (
        challenge TEXT PRIMARY KEY,
        purpose TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS setup_failures (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grant_activity (
        grant_id TEXT PRIMARY KEY,
        last_used INTEGER NOT NULL,
        requests INTEGER NOT NULL
      );
    `);
  }

  hasPasskey(): boolean {
    return this.sql.exec("SELECT 1 FROM passkeys LIMIT 1").toArray().length > 0;
  }

  credentialIds(): { id: string; transports: string[] }[] {
    return this.sql
      .exec("SELECT id, transports FROM passkeys")
      .toArray()
      .map((r) => ({ id: r.id as string, transports: JSON.parse(r.transports as string) }));
  }

  getPasskey(id: string): StoredPasskey | null {
    const row = this.sql.exec("SELECT * FROM passkeys WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    return {
      id: row.id as string,
      publicKey: new Uint8Array(row.public_key as ArrayBuffer),
      counter: row.counter as number,
      transports: JSON.parse(row.transports as string),
    };
  }

  addPasskey(passkey: StoredPasskey) {
    this.sql.exec(
      "INSERT INTO passkeys (id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?)",
      passkey.id,
      passkey.publicKey.slice().buffer,
      passkey.counter,
      JSON.stringify(passkey.transports ?? []),
      Date.now(),
    );
  }

  updateCounter(id: string, counter: number) {
    this.sql.exec("UPDATE passkeys SET counter = ? WHERE id = ?", counter, id);
  }

  saveChallenge(challenge: string, purpose: "register" | "authenticate", ttlMs = 5 * 60_000) {
    this.sql.exec("DELETE FROM challenges WHERE expires_at < ?", Date.now());
    // Anyone can ask for a challenge, so cap the table: drop the oldest beyond 1000. The cap is high so a
    // flood that gets past the rate limit cannot push out the owner's challenge during a login.
    this.sql.exec(
      "DELETE FROM challenges WHERE challenge NOT IN (SELECT challenge FROM challenges ORDER BY expires_at DESC LIMIT 999)",
    );
    this.sql.exec("INSERT INTO challenges (challenge, purpose, expires_at) VALUES (?, ?, ?)", challenge, purpose, Date.now() + ttlMs);
  }

  /** Single use: a challenge is deleted the first time anyone presents it. */
  consumeChallenge(challenge: string, purpose: "register" | "authenticate"): boolean {
    const cursor = this.sql.exec(
      "DELETE FROM challenges WHERE challenge = ? AND purpose = ? AND expires_at >= ?",
      challenge,
      purpose,
      Date.now(),
    );
    return cursor.rowsWritten > 0;
  }

  isSetupLocked(): boolean {
    this.sql.exec("DELETE FROM setup_failures WHERE at < ?", Date.now() - SETUP_FAILURE_WINDOW_MS);
    return (this.sql.exec("SELECT COUNT(*) AS n FROM setup_failures").one().n as number) >= MAX_SETUP_FAILURES;
  }

  recordSetupFailure() {
    this.sql.exec("INSERT INTO setup_failures (at) VALUES (?)", Date.now());
  }

  /** Records one authenticated request for a grant. Grant ids come from validated tokens only. */
  touchGrant(grantId: string) {
    this.sql.exec(
      `INSERT INTO grant_activity (grant_id, last_used, requests) VALUES (?, ?, 1)
       ON CONFLICT (grant_id) DO UPDATE SET last_used = excluded.last_used, requests = requests + 1`,
      grantId,
      Date.now(),
    );
  }

  grantActivity(): Record<string, { lastUsed: number; requests: number }> {
    const activity: Record<string, { lastUsed: number; requests: number }> = {};
    for (const r of this.sql.exec("SELECT grant_id, last_used, requests FROM grant_activity").toArray()) {
      activity[r.grant_id as string] = { lastUsed: r.last_used as number, requests: r.requests as number };
    }
    return activity;
  }

  forgetGrant(grantId: string) {
    this.sql.exec("DELETE FROM grant_activity WHERE grant_id = ?", grantId);
  }
}

export function ownerAuth(env: Env) {
  return env.OWNER_AUTH.get(env.OWNER_AUTH.idFromName("owner"));
}
