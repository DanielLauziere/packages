/**
 * The ticket-log ledger: mint → insert → apply → mark (CORE-LOGIC-TICKET-LOGS.md
 * Flow 1 and section 2d). Single implementation shared by the web client and
 * the RN app — both previously kept drifted copies.
 *
 * Everything touching the DB, the clock, or the client's reactive layer is
 * injected (`LedgerDeps`), so this module is pure orchestration of the
 * documented contract:
 *
 *  - appendLog  mints a uuidv7 embedding the minted time_stamp, windows
 *               time_stamp by the server offset, sanitizes the payload,
 *               writes the row, applies it immediately (local-first), then
 *               marks the ledger.
 *  - insertLog  (sync delivery) skips only logs whose ledger row is actually
 *               applied — a mere claim row must not block re-insertion.
 *  - applyLog   claims, applies, marks; failures bump retry_count and
 *               schedule next_retry_at = now + min(retry_count + 1, 6) × 10s
 *               (RETRY_BACKOFF_CAP_STEPS — capped at 60s so a late
 *               dependency is picked up within a minute).
 *               MISSING_DEPENDENCY backoffs without throwing (returns false).
 *
 * No function holds an outer transaction: if apply fails the ticket_log row
 * MUST persist (unapplied) so the apply loop can retry — a ROLLBACK would
 * erase it locally while peers/server keep it (permanent divergence).
 */

import { sanitizePayload } from './sanitizePayload.js';
import {
  applyTicketLog,
  claimLog,
  compareLogEntries,
  failLog,
  markLogApplied,
  type TicketLogEntry,
} from './applyTicketLog.js';
import type { DbAdapter } from './dbAdapter.js';
import {
  parseServerTimestampOffset,
  RETRY_BACKOFF_CAP_STEPS,
} from './consts.js';
import { rowTimeStamp } from './ticketLogWire.js';
import { newUuidV7 } from './uuidv7.js';

/** Log row as read from ticket_log / exchanged with peers (both clients'
 *  `TicketLog` satisfies it). */
export interface TicketLogRow {
  uuid: string;
  ticket_uuid: string;
  location_group_uuid: string;
  action: string;
  payload?: unknown;
  time_stamp?: number | string | null;
  admin_uuid?: string | null;
}

export interface LedgerLogger {
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
}

const consoleLogger: LedgerLogger = {
  warn: (msg, meta) => console.warn(msg, meta),
  error: (msg, meta) => console.error(msg, meta),
};

export interface LedgerDeps {
  /** Raw write against the real DB (NOT the apply adapter's write buffer). */
  run(sql: string, params?: any[]): Promise<void>;
  /** Raw read against the real DB (Tauri's adapter cache can be stale). */
  query(sql: string, params?: any[]): Promise<any[]>;
  /** Apply one entry — the client wraps engine applyTicketLog with its
   *  DbAdapter and (FE) its write lock. */
  applyEntry(entry: TicketLogEntry): Promise<void>;
  /** Server-clock offset in ms — every minted time_stamp is windowed by it. */
  serverOffsetMs(): Promise<number>;
  /** Fresh uuid for a minted log. Default: uuidv7 embedding the row's
   *  time_stamp — override only if you know what you're doing (the uuid
   *  IS the wire's per-ordering signal; see uuidv7.ts). */
  newUuid?: (time_stamp: number) => string;
  /** Notify the client's reactive layer (live queries / P2P push). */
  notify(ticketUuid?: string, action?: string): void;
  /** Optional whole-flow write lock (RN `withDbLock`). Default: identity.
   *  FE leaves this unset — its lock lives inside `applyEntry`. */
  lock?<T>(fn: () => Promise<T>): Promise<T>;
  /** Optional logger (RN routes to its file logger). Default: console. */
  logger?: LedgerLogger;
}

function fromSyncLog(log: TicketLogRow): TicketLogEntry {
  return {
    uuid: log.uuid,
    ticket_uuid: log.ticket_uuid,
    location_group_uuid: log.location_group_uuid,
    action: log.action,
    payload: sanitizePayload(log.payload),
    // Coerce: a driver may hand back INTEGER as a string — a raw cast would
    // make compareLogEntries compare lexicographically and silently reorder
    // the deterministic apply order. Missing/null keeps the old ?? 0 result.
    time_stamp: Number(log.time_stamp ?? 0),
    admin_uuid: log.admin_uuid ?? undefined,
  };
}

/** Local mutation → log: mint, insert, apply immediately, mark applied. */
export async function appendLog(
  deps: LedgerDeps,
  input: Omit<TicketLogEntry, 'uuid'>,
): Promise<TicketLogEntry> {
  const lock = deps.lock ?? ((fn: () => Promise<TicketLogEntry>) => fn());
  const logger = deps.logger ?? consoleLogger;
  return lock(async () => {
    const rawOffset = await deps.serverOffsetMs();
    const offset = parseServerTimestampOffset(rawOffset);
    if (offset === null) {
      logger.warn(
        'SERVER_TIMESTAMP_OFFSET outside ±30 minutes; using device clock',
        { offset: rawOffset },
      );
    }
    const now = Date.now() + (offset ?? 0);

    // `device_id` rides the row's PAYLOAD (no schema change). The baton
    // passes the acting device with its own row; otherwise the ticket's FIRST
    // staff row is stamped once with this device — that row is how peers and
    // the server learn the creating device that seeds the print chain's
    // chain[0] via `CHAIN_SEED_SQL` (backlog item 4). Guest/anonymous appends
    // (no admin) never stamp, so guest tickets stay device-less.
    let payload = sanitizePayload(input.payload);
    if (!payload?.device_id && input.admin_uuid) {
      const prior = await deps.query(
        `SELECT 1 FROM ticket_log WHERE ticket_uuid = ? LIMIT 1`,
        [input.ticket_uuid],
      );
      if (!prior?.length) {
        const rows = await deps.query(
          `SELECT value FROM key_value WHERE key = 'device_uuid' LIMIT 1`,
        );
        const deviceId = rows?.[0]?.value;
        if (typeof deviceId === 'string' && deviceId) {
          payload = { ...payload, device_id: deviceId };
        }
      }
    }

    const entry: TicketLogEntry = {
      uuid: (deps.newUuid ?? newUuidV7)(now),
      ticket_uuid: input.ticket_uuid,
      location_group_uuid: input.location_group_uuid,
      action: input.action,
      payload,
      time_stamp: now,
      admin_uuid: input.admin_uuid,
    };

    await deps.run(
      `INSERT INTO ticket_log (uuid, ticket_uuid, location_group_uuid, action, payload, time_stamp, admin_uuid)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(uuid) DO NOTHING`,
      [
        entry.uuid,
        entry.ticket_uuid,
        entry.location_group_uuid,
        entry.action,
        JSON.stringify(entry.payload),
        entry.time_stamp,
        entry.admin_uuid ?? null,
      ],
    );

    await deps.applyEntry(entry);

    await deps.run(
      `INSERT OR IGNORE INTO ticket_log_applied (uuid, time_stamp, backgrounded_at) VALUES (?, ?, NULL)`,
      [entry.uuid, entry.time_stamp],
    );

    deps.notify(entry.ticket_uuid, entry.action);
    return entry;
  });
}

/** Sync delivery: park the row unless the log already ran. */
export async function insertLog(
  deps: LedgerDeps,
  log: TicketLogRow,
): Promise<void> {
  const entry = fromSyncLog(log);
  // The stored row and everything downstream of it must agree on the time.
  // A lifecycle row's payload carries its real pre-wire time (see
  // `withCompletionTimeStamp`); a synced device restores it so lag metrics
  // read the same as on the authoring device.
  const restored = rowTimeStamp(entry);
  if (restored != null) entry.time_stamp = restored;

  // Skip only when the log is actually applied (time_stamp set) — a mere
  // claim row must not block re-inserting the ticket_log row.
  const applied = await deps.query(
    `SELECT 1 FROM ticket_log_applied WHERE uuid = ? AND time_stamp IS NOT NULL LIMIT 1`,
    [entry.uuid],
  );
  if (applied.length > 0) return;

  const payloadString =
    entry.payload == null
      ? null
      : typeof entry.payload === 'string'
        ? entry.payload
        : JSON.stringify(entry.payload);

  await deps.run(
    `INSERT OR IGNORE INTO ticket_log (uuid, ticket_uuid, location_group_uuid, action, payload, time_stamp, admin_uuid)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(uuid) DO NOTHING`,
    [
      entry.uuid,
      entry.ticket_uuid,
      entry.location_group_uuid,
      entry.action,
      payloadString,
      // The wire stamps every row of a ticket group with the group's newest
      // time, which zeroes any metric subtracting two of the ticket's own
      // rows. A lifecycle row carries its real time in the payload — restore
      // it, so a synced device measures lags the same as the authoring one.
      rowTimeStamp(entry) ?? entry.time_stamp,
      entry.admin_uuid ?? null,
    ],
  );
}

/** Claim → apply → mark, with the documented backoff on failure.
 *  Returns false when the log was skipped (already applied) or backed off
 *  (MISSING_DEPENDENCY); rethrows every other apply error after recording
 *  the retry. */
export async function applyLog(deps: LedgerDeps, log: TicketLogRow): Promise<boolean> {
  const lock = deps.lock ?? ((fn: () => Promise<boolean>) => fn());
  return lock(async () => {
    const entry = fromSyncLog(log);
    const logger = deps.logger ?? consoleLogger;

    // Already-applied check reads the real DB, never the adapter cache —
    // on Tauri the cache can be stale after writes and would make logs
    // retry indefinitely even after being marked applied.
    const applied = await deps.query(
      `SELECT 1 FROM ticket_log_applied WHERE uuid = ? AND time_stamp IS NOT NULL LIMIT 1`,
      [entry.uuid],
    );
    if (applied.length > 0) return false;

    // No canApplyLog pre-flight — the engine's own FK checks are the single
    // source of truth. The claim row is written before apply (outside any
    // transaction): the engine buffers its own writes and flushes them as
    // one atomic batch; a manual BEGIN here would swallow other flows'
    // statements and ROLLBACK would erase them.
    await deps.run(
      `INSERT OR IGNORE INTO "ticket_log_applied" ("uuid", "time_stamp", "retry_count", "backgrounded_at") VALUES (?, NULL, 0, NULL)`,
      [entry.uuid],
    );

    try {
      await deps.applyEntry(entry);

      await deps.run(
        `UPDATE "ticket_log_applied" SET "time_stamp" = ?, "retry_count" = NULL, "next_retry_at" = NULL, "last_error" = NULL, "backgrounded_at" = NULL WHERE "uuid" = ?`,
        [entry.time_stamp, entry.uuid],
      );
      return true;
    } catch (e) {
      const now = Date.now();
      const msg = e instanceof Error ? e.message : String(e);
      const isMissingDep = msg.includes('MISSING_DEPENDENCY');

      // Failure: bump retry_count, schedule
      // now + min(retry_count + 1, RETRY_BACKOFF_CAP_STEPS) × 10s (cap = 60s
      // so a late dependency is picked up within a minute, not minutes).
      await deps.run(
        `UPDATE "ticket_log_applied" SET "retry_count" = COALESCE("retry_count", 0) + 1, "next_retry_at" = ? + MIN(COALESCE("retry_count", 0) + 1, ?) * 10000, "last_error" = ? WHERE "uuid" = ?`,
        [now, RETRY_BACKOFF_CAP_STEPS, msg.slice(0, 255), entry.uuid],
      );

      if (isMissingDep) {
        // Dependency may arrive later via ref-data sync — backoff, don't throw.
        logger.warn('MISSING_DEPENDENCY (will retry)', {
          uuid: entry.uuid,
          action: entry.action,
        });
        return false;
      }

      logger.error('APPLY FAILED (will retry)', e);
      throw e;
    }
  });
}

export interface TicketGroupDeps {
  /** One shared adapter for the whole group — its BEGIN/COMMIT interception
   *  coalesces each log's writes into one atomic flush (the per-log claim
   *  and mark land as direct writes, not per-statement notifies). */
  adapter: DbAdapter;
  /** Raw read against the real DB (already-applied check) — same contract
   *  as LedgerDeps.query. */
  query(sql: string, params?: any[]): Promise<any[]>;
  /** Optional whole-flow write lock (RN `withDbLock`). FE: caller holds it. */
  lock?<T>(fn: () => Promise<T>): Promise<T>;
  /** Optional logger (RN routes to its file logger). Default: console. */
  logger?: LedgerLogger;
}

/** SQLite's default parameter ceiling is 999 on old builds — chunk the
 *  batched already-applied check well under it. */
const APPLIED_CHECK_CHUNK = 400;

/** Grouped apply (CORE-LOGIC-TICKET-LOGS.md Flow 2, group variant): claim →
 *  apply → mark for a whole set of logs (typically one ticket's logs) through
 *  ONE shared adapter, preserving the per-log ledger contract:
 *
 *  - already-applied logs are skipped via ONE batched read per chunk;
 *  - claims/marks/failures are per log and written OUTSIDE the buffered
 *    transaction (a failed log keeps its claim + retry backoff — the loop
 *    can re-fetch and retry it);
 *  - apply + mark of one log are wrapped in BEGIN/COMMIT so the adapter
 *    coalesces that log's writes into atomic flushes; on failure ROLLBACK
 *    discards only the unflushed tail;
 *  - MISSING_DEPENDENCY records the backoff and skips (returns in `skipped`),
 *    every other failure is recorded in `errors` — one bad log never stops
 *    the rest of the group.
 *
 * Caller owns locking (FE wraps withWriteLock) and notification (one notify
 * per group after a non-zero applied count). */
export async function applyTicketGroup(
  deps: TicketGroupDeps,
  logs: TicketLogRow[],
): Promise<{
  applied: number;
  skipped: number;
  errors: { entry: TicketLogEntry; error: unknown }[];
}> {
  const lock = deps.lock ?? ((fn: () => Promise<any>) => fn());
  return lock(async () => {
    const { adapter, query } = deps;
    const logger = deps.logger ?? consoleLogger;
    let applied = 0;
    let skipped = 0;
    const errors: { entry: TicketLogEntry; error: unknown }[] = [];

    if (!logs.length) return { applied, skipped, errors };

    const entries = logs.map(fromSyncLog).sort(compareLogEntries);

    // Revalidate the queue snapshot against the real ticket_log table while
    // holding the apply lock. Another worker may have applied and pruned these
    // rows after this queue was selected; replaying that stale snapshot would
    // recreate an expired ticket after its applied-ledger rows were deleted.
    const appliedSet = new Set<string>();
    const presentSet = new Set<string>();
    for (let i = 0; i < entries.length; i += APPLIED_CHECK_CHUNK) {
      const chunk = entries.slice(i, i + APPLIED_CHECK_CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = await query(
        `SELECT tl."uuid", applied."uuid" AS "applied_uuid"
         FROM "ticket_log" tl
         LEFT JOIN "ticket_log_applied" applied
           ON applied."uuid" = tl."uuid" AND applied."time_stamp" IS NOT NULL
         WHERE tl."uuid" IN (${placeholders})`,
        chunk.map((e) => e.uuid),
      );
      for (const row of rows) {
        const uuid = String(row.uuid);
        presentSet.add(uuid);
        if (row.applied_uuid != null) appliedSet.add(uuid);
      }
    }

    for (const entry of entries) {
      if (!presentSet.has(entry.uuid)) {
        skipped++;
        continue;
      }
      if (appliedSet.has(entry.uuid)) {
        skipped++;
        continue;
      }
      try {
        // Claim first, outside any transaction: it must survive a failed
        // apply so failLog's retry state has a row to update.
        await claimLog(adapter, entry);

        await adapter.run('BEGIN');
        try {
          await applyTicketLog(adapter, entry);
          await markLogApplied(adapter, entry);
          await adapter.run('COMMIT');
          applied++;
          appliedSet.add(entry.uuid);
        } catch (error) {
          await adapter.run('ROLLBACK');

          const msg =
            error instanceof Error ? error.message : String(error);
          // Same backoff write as LedgerDeps.applyLog — MISSING_DEPENDENCY
          // must park with retry state, not hot-loop the apply pass.
          await failLog(adapter, entry, msg);

          if (msg.includes('MISSING_DEPENDENCY')) {
            logger.warn('MISSING_DEPENDENCY (will retry)', {
              uuid: entry.uuid,
              action: entry.action,
            });
            skipped++;
            continue;
          }

          logger.error('APPLY FAILED (will retry)', error);
          errors.push({ entry, error });
        }
      } catch (fatal) {
        // e.g. the claim write itself failed — record and keep going.
        errors.push({ entry, error: fatal });
      }
    }

    return { applied, skipped, errors };
  });
}
