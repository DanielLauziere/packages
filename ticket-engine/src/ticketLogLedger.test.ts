import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  appendLog,
  insertLog,
  applyLog,
  applyTicketGroup,
  type LedgerDeps,
  type TicketLogRow,
} from "./ticketLogLedger.js";
import type { TicketLogEntry } from "./applyTicketLog.js";
import {
  decodeTicketLogGroup,
  encodeTicketLogGroup,
} from "./ticketLogWire.js";
import { isUuidV7, newUuidV7, uuidTimeLead } from "./uuidv7.js";

type Recorded = { sql: string; params?: any[] };

function makeRow(over: Partial<TicketLogRow> = {}): TicketLogRow {
  return {
    uuid: over.uuid ?? "log-1",
    ticket_uuid: over.ticket_uuid ?? "t-1",
    location_group_uuid: over.location_group_uuid ?? "lg-1",
    action: over.action ?? "ADD_ITEM",
    payload: over.payload ?? { menu_item_uuid: "m-1" },
    time_stamp: over.time_stamp ?? 1000,
    admin_uuid: over.admin_uuid ?? "admin-1",
  };
}

function makeDeps() {
  const runs: Recorded[] = [];
  const queries: { sql: string; params?: any[] }[] = [];
  let queryResults: any[][] = [];
  const applyEntry = vi.fn(async (_entry: TicketLogEntry) => {});
  const notify = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  let uuidCounter = 0;

  const deps: LedgerDeps = {
    run: async (sql, params) => {
      runs.push({ sql, params });
    },
    query: async (sql, params) => {
      queries.push({ sql, params });
      return queryResults.length > 0 ? queryResults.shift()! : [];
    },
    applyEntry,
    serverOffsetMs: async () => 5000,
    newUuid: () => `uuid-${++uuidCounter}`,
    notify,
    logger: { warn, error },
  };

  return {
    deps,
    runs,
    queries,
    applyEntry,
    notify,
    warn,
    error,
    setQueryResults: (...results: any[][]) => {
      queryResults = results;
    },
  };
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(1_000_000);
});

describe("appendLog", () => {
  it("defaults newUuid to a uuidv7 embedding the minted time_stamp", async () => {
    // The uuid IS the compact wire's only per-row ordering signal; the
    // invariant uuid-lead == time_stamp is what makes every device's LWW
    // tie-break agree (uuidv7.ts header).
    const ctx = makeDeps();
    delete ctx.deps.newUuid; // no injection → engine default
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: { menu_item_uuid: "m-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });

    expect(isUuidV7(entry.uuid)).toBe(true);
    // offset-windowed minted stamp (Date.now 1_000_000 + offset 5_000),
    // NOT the raw clock.
    expect(uuidTimeLead(entry.uuid)).toBe(
      entry.time_stamp.toString(16).padStart(12, "0"),
    );
    expect(entry.time_stamp).toBe(1_005_000);
  });

  it("mints an entry windowed by the server offset, inserts, applies, marks, notifies", async () => {
    const ctx = makeDeps();
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: { menu_item_uuid: "m-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });

    expect(entry.uuid).toBe("uuid-1");
    expect(entry.time_stamp).toBe(1_005_000);

    const sqls = ctx.runs.map((r) => r.sql);
    expect(sqls).toHaveLength(2);
    expect(sqls[0]).toContain("INSERT INTO ticket_log");
    expect(sqls[0]).toContain("ON CONFLICT(uuid) DO NOTHING");
    expect(sqls[1]).toContain("INSERT OR IGNORE INTO ticket_log_applied");

    expect(ctx.applyEntry).toHaveBeenCalledWith(
      expect.objectContaining({ uuid: "uuid-1", time_stamp: 1_005_000 }),
    );
    expect(ctx.notify).toHaveBeenCalledTimes(1);
  });

  it("uses the device clock when the stored server offset exceeds the bound", async () => {
    const ctx = makeDeps();
    ctx.deps.serverOffsetMs = async () => 1_800_001;
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: { menu_item_uuid: "m-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });

    expect(entry.time_stamp).toBe(1_000_000);
    expect(ctx.warn).toHaveBeenCalledWith(
      "SERVER_TIMESTAMP_OFFSET outside ±30 minutes; using device clock",
      { offset: 1_800_001 },
    );
  });

  it("sanitizes payload undefined → null before writing", async () => {
    const ctx = makeDeps();
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "SET_ITEM_NOTE",
      payload: { note: undefined },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });
    expect(entry.payload).toEqual({ note: null });
    const insertParams = ctx.runs[0]!.params!;
    expect(insertParams[4]).toBe('{"note":null}');
  });

  it("stores local logs without backend-sync bookkeeping columns", async () => {
    const ctx = makeDeps();
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: { menu_item_uuid: "m-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });

    expect(entry.uuid).toBe("uuid-1");
    expect(entry.time_stamp).toBe(1_005_000);

    const insertSql = ctx.runs[0]!.sql;
    expect(insertSql).not.toContain("is_pending_push");
    expect(ctx.applyEntry).toHaveBeenCalledWith(
      expect.objectContaining({ uuid: "uuid-1", time_stamp: 1_005_000 }),
    );
    expect(ctx.notify).toHaveBeenCalledTimes(1);
  });

  it("keeps the log row when apply throws (no outer transaction, no mark)", async () => {
    const ctx = makeDeps();
    ctx.applyEntry.mockRejectedValueOnce(new Error("boom"));

    await expect(
      appendLog(ctx.deps, {
        ticket_uuid: "t-1",
        location_group_uuid: "lg-1",
        action: "ADD_ITEM",
        payload: {},
        time_stamp: 0 as any,
        admin_uuid: "admin-1",
      }),
    ).rejects.toThrow("boom");

    // insert ran, ledger mark did NOT, notify did NOT
    expect(ctx.runs).toHaveLength(1);
    expect(ctx.notify).not.toHaveBeenCalled();
  });

  it("wraps the whole flow in deps.lock when provided (RN withDbLock)", async () => {
    const ctx = makeDeps();
    const order: string[] = [];
    const lock = async <T>(fn: () => Promise<T>): Promise<T> => {
      order.push("lock-in");
      const out = await fn();
      order.push("lock-out");
      return out;
    };
    ctx.deps.lock = lock;
    ctx.applyEntry.mockImplementation(async () => {
      order.push("apply");
    });

    await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: {},
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });
    expect(order).toEqual(["lock-in", "apply", "lock-out"]);
  });

  // Backlog item 4: the ticket's FIRST staff row carries `payload.device_id`
  // once — the channel peers and the server read to seed chain[0]
  // (`ticket.device_uuid`).
  it("stamps device_id on the ticket's first staff row", async () => {
    const ctx = makeDeps();
    // 1st query: no prior rows → 2nd query: this device's id.
    ctx.setQueryResults([], [{ value: "dev-9" }]);
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: { menu_item_uuid: "m-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });
    expect(entry.payload).toEqual({ menu_item_uuid: "m-1", device_id: "dev-9" });
  });

  it("does not stamp once the ticket already has rows", async () => {
    const ctx = makeDeps();
    ctx.setQueryResults([{ 1: 1 }]); // prior row exists → no device lookup
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "ADD_ITEM",
      payload: { menu_item_uuid: "m-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });
    expect(entry.payload).toEqual({ menu_item_uuid: "m-1" });
    expect(ctx.queries).toHaveLength(1);
  });

  it("never stamps guest/anonymous appends (no admin) — guest tickets stay device-less", async () => {
    const ctx = makeDeps();
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "SET_GUEST",
      payload: { guest_user_name: "g" },
      time_stamp: 0 as any,
    });
    expect(entry.payload).toEqual({ guest_user_name: "g" });
    expect(ctx.queries).toHaveLength(0);
  });

  it("keeps an explicit payload device_id untouched (baton rows)", async () => {
    const ctx = makeDeps();
    const entry = await appendLog(ctx.deps, {
      ticket_uuid: "t-1",
      location_group_uuid: "lg-1",
      action: "PRINT_SUCCESS",
      payload: { device_id: "dev-1" },
      time_stamp: 0 as any,
      admin_uuid: "admin-1",
    });
    expect(entry.payload).toEqual({ device_id: "dev-1" });
    expect(ctx.queries).toHaveLength(0);
  });

});

describe("insertLog", () => {
  it("skips when the ledger row is actually applied (time_stamp set)", async () => {
    const ctx = makeDeps();
    ctx.setQueryResults([[{ 1: 1 }]]);
    await insertLog(ctx.deps, makeRow());
    expect(ctx.runs).toHaveLength(0);
  });

  it("inserts when no ledger row exists (claim rows do not block)", async () => {
    const ctx = makeDeps();
    await insertLog(ctx.deps, makeRow({ payload: { a: 1 } }));
    expect(ctx.runs).toHaveLength(1);
    expect(ctx.runs[0]!.sql).toContain("INSERT OR IGNORE INTO ticket_log");
    expect(ctx.runs[0]!.params![4]).toBe('{"a":1}');
  });

  it("stores server-delivered logs without outbox bookkeeping", async () => {
    const ctx = makeDeps();
    await insertLog(ctx.deps, makeRow());
    const insert = ctx.runs.find((r) =>
      r.sql.includes("INSERT OR IGNORE INTO ticket_log"),
    );
    expect(insert).toBeDefined();
    expect(insert!.sql).not.toContain("is_pending_push");
    expect(ctx.runs).toHaveLength(1);
  });

  it("restores a lifecycle row's timestamp from its sync payload", async () => {
    const ctx = makeDeps();
    await insertLog(
      ctx.deps,
      makeRow({
        action: "SET_STATUS_COMPLETE",
        payload: { timeStamp: 4242 },
        time_stamp: 9000,
      }),
    );

    expect(ctx.runs[0]!.params![5]).toBe(4242);
  });
});

describe("applyLog", () => {
  it("returns false without claiming when already applied", async () => {
    const ctx = makeDeps();
    ctx.setQueryResults([[{ 1: 1 }]]);
    const ok = await applyLog(ctx.deps, makeRow());
    expect(ok).toBe(false);
    expect(ctx.runs).toHaveLength(0);
    expect(ctx.applyEntry).not.toHaveBeenCalled();
  });

  it("claims, applies, marks, and returns true", async () => {
    const ctx = makeDeps();
    const ok = await applyLog(ctx.deps, makeRow({ time_stamp: 42 }));
    expect(ok).toBe(true);
    const sqls = ctx.runs.map((r) => r.sql);
    expect(sqls[0]).toContain('INSERT OR IGNORE INTO "ticket_log_applied"');
    expect(sqls[0]).toContain("VALUES (?, NULL, 0, NULL)");
    expect(ctx.applyEntry).toHaveBeenCalledTimes(1);
    expect(sqls[1]).toContain('SET "time_stamp" = ?');
    expect(sqls[1]).toContain('"backgrounded_at" = NULL');
    expect(ctx.runs[1]!.params).toEqual([42, "log-1"]);
  });

  it("backs off without throwing on MISSING_DEPENDENCY (returns false)", async () => {
    const ctx = makeDeps();
    ctx.applyEntry.mockRejectedValueOnce(new Error("MISSING_DEPENDENCY"));
    const ok = await applyLog(ctx.deps, makeRow());
    expect(ok).toBe(false);
    // claim + failLog bump
    expect(ctx.runs).toHaveLength(2);
    expect(ctx.runs[1]!.sql).toContain('"retry_count" = COALESCE("retry_count", 0) + 1');
    expect(ctx.warn).toHaveBeenCalledWith(
      "MISSING_DEPENDENCY (will retry)",
      expect.objectContaining({ uuid: "log-1" }),
    );
    expect(ctx.error).not.toHaveBeenCalled();
  });

  it("records the retry and rethrows other apply errors", async () => {
    const ctx = makeDeps();
    ctx.applyEntry.mockRejectedValueOnce(new Error("SQLITE_CORRUPT"));
    await expect(applyLog(ctx.deps, makeRow())).rejects.toThrow("SQLITE_CORRUPT");
    expect(ctx.runs).toHaveLength(2);
    expect(ctx.error).toHaveBeenCalled();
  });
});

// fromSyncLog numeric hardening: a driver may return INTEGER columns as
// strings — the entry handed to apply must carry a number so the
// (priority, time_stamp, uuid) sort stays numeric, never lexicographic.
describe("fromSyncLog time_stamp coercion", () => {
  it("applyLog coerces a stringified time_stamp to a number before apply/mark", async () => {
    const ctx = makeDeps();
    const ok = await applyLog(ctx.deps, makeRow({ time_stamp: "1700000000000" as any }));
    expect(ok).toBe(true);
    expect(ctx.applyEntry).toHaveBeenCalledWith(
      expect.objectContaining({ time_stamp: 1_700_000_000_000 }),
    );
    // markLogApplied stamps the coerced number, not the raw string.
    expect(ctx.runs[1]!.params).toEqual([1_700_000_000_000, "log-1"]);
  });

  it("stringified time_stamps still sort numerically in applyTicketGroup", async () => {
    // Lexicographically "1000" < "999" — without coercion the 1000 log would
    // claim first, inverting the deterministic replay order.
    const runs: Recorded[] = [];
    const adapter = {
      run: async (sql: string, params?: any[]) => {
        runs.push({ sql, params });
      },
      query: async () => [],
    } as any;
    const rows: TicketLogRow[] = [
      makeRow({ uuid: "lg-early", action: "PRINT_SUCCESS", time_stamp: "1000" as any }),
      makeRow({ uuid: "lg-late", action: "PRINT_SUCCESS", time_stamp: "999" as any }),
    ];

    const res = await applyTicketGroup({
      adapter,
      query: async (_sql, params = []) =>
        (params as string[]).map((uuid) => ({ uuid, applied_uuid: null })),
    }, rows);
    expect(res.applied).toBe(2);
    expect(res.errors).toEqual([]);

    const claims = runs
      .filter((r) => r.sql.includes('INSERT OR IGNORE INTO "ticket_log_applied"'))
      .map((r) => r.params![0]);
    // 999 < 1000 numerically → the older log claims first.
    expect(claims).toEqual(["lg-late", "lg-early"]);
  });
});

describe("insertLog restores a synced row's own time", () => {
  // A ticket group crosses the wire with one timestamp for every row. The
  // lifecycle rows carry their real time in the payload; insertLog must put it
  // back, or the Start dashboard's lag metrics read zero on the receiving
  // device while the authoring device reads them correctly.
  const lifecycle = [
    { uuid: "c", action: "SET_STATUS_COMPLETE", payload: {}, time_stamp: 1000 },
    { uuid: "a", action: "SET_STATUS_ACCEPTED", payload: {}, time_stamp: 5000 },
    { uuid: "r", action: "SET_STATUS_READY", payload: {}, time_stamp: 21000 },
    { uuid: "p", action: "SET_STATUS_PAID", payload: {}, time_stamp: 31000 },
  ];

  it("writes the payload time, not the collapsed group time", async () => {
    const { deps } = makeDeps();
    const rows = decodeTicketLogGroup(
      "t-1",
      "lg-1",
      encodeTicketLogGroup(lifecycle),
    );
    // The wire collapsed every row to the group time…
    expect(rows.every((row) => row.time_stamp === 31000)).toBe(true);

    const recorded: Recorded[] = [];
    const capture = {
      ...deps,
      run: async (sql: string, params?: any[]) => {
        recorded.push({ sql, params });
      },
    };
    for (const row of rows) await insertLog(capture, row);

    const byUuid = new Map<string, any[]>();
    for (const r of recorded) {
      if (!r.sql.includes("INSERT OR IGNORE INTO ticket_log")) continue;
      byUuid.set(r.params![0] as string, r.params!);
    }
    // …and insertLog restored each row's own time.
    expect(byUuid.get("c")![5]).toBe(1000);
    expect(byUuid.get("a")![5]).toBe(5000);
    expect(byUuid.get("r")![5]).toBe(21000);
    expect(byUuid.get("p")![5]).toBe(31000);
  });

  it("keeps the group time for a non-lifecycle row", async () => {
    const { deps } = makeDeps();
    const recorded: Recorded[] = [];
    const capture = {
      ...deps,
      run: async (sql: string, params?: any[]) => {
        recorded.push({ sql, params });
      },
    };
    await insertLog(
      capture,
      makeRow({ uuid: "i", action: "ADD_ITEM", time_stamp: 31000 }),
    );
    const insert = recorded.find((r) =>
      r.sql.includes("INSERT OR IGNORE INTO ticket_log"),
    );
    expect(insert?.params?.[5]).toBe(31000);
  });
});
