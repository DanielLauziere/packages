import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import { DatabaseSync } from 'node:sqlite'
import { applyDdl, seedGroupDatabase, applyTicketLog, FULL_DDL, type DbAdapter } from './index.js'
import type { TicketLogEntry } from './applyTicketLog.js'

/**
 * GAP-17: the resulting STATE of `ticket_promotion` uniqueness, not the SQL
 * text. The shared apply-parity corpus already pins the happy replace (two
 * APPLY_PROMOTION logs on one item → one row); this pins the case it cannot
 * express: a row that already holds the item's unique slot under a DIFFERENT
 * ticket (replayed seed / duplicated ticket).
 *
 * Contract pinned here (mirrored in omni/src/domain/promotion_conflict_pg_test.go
 * — change both together): the DELETE is scoped to the applying ticket, so the
 * foreign row survives, and `INSERT OR IGNORE` (Go: `ON CONFLICT DO NOTHING`)
 * swallows the unique violation — the log applies without error and without
 * writing a row for this ticket. Change both tests together.
 */

function makeAdapter(db: DatabaseSync): DbAdapter {
  return {
    async run(sql: string, params: unknown[] = []) {
      db.prepare(sql).run(...(params as any[]))
    },
    async query(sql: string, params: unknown[] = []): Promise<any[]> {
      return db.prepare(sql).all(...(params as any[])) as any[]
    },
  }
}

const refs = {
  country: [
    { uuid: 'ct-1', name: 'El Salvador', nombre: 'El Salvador', iso2: 'SV', iso3: 'SLV', phone_code: 503 },
  ],
  location_group: [
    { uuid: 'lg-1', name: 'Main', country_uuid: 'ct-1' },
  ],
  menu_item: [
    {
      uuid: 'mi1', name: 'Cheeseburger', description: '',
      price_whole: 5, price_hundredths: 0, active: 1, complete: 0,
      location_group_uuid: 'lg-1', cache: '{}',
    },
  ],
  promotion: [
    { uuid: 'promoA', name: 'A', type: 'PROMOTION', active: 1, location_group_uuid: 'lg-1' },
    { uuid: 'promoB', name: 'B', type: 'PROMOTION', active: 1, location_group_uuid: 'lg-1' },
  ],
  admin: [{ uuid: 'admin1', user_name: 'admin', password_hash: 'x' }],
}

function log(uuid: string, ticket: string, payload: Record<string, unknown>, time: number): TicketLogEntry {
  return {
    uuid,
    ticket_uuid: ticket,
    location_group_uuid: 'lg-1',
    admin_uuid: 'admin1',
    action: 'APPLY_PROMOTION',
    payload,
    time_stamp: time,
  } as TicketLogEntry
}

describe('ticket_promotion unique-slot conflict (parity with Go promotion_conflict_pg_test)', () => {
  let db: DatabaseSync

  beforeEach(async () => {
    db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    await applyDdl(makeAdapter(db), FULL_DDL)
    await seedGroupDatabase(makeAdapter(db), refs as never)
  })

  afterEach(() => db.close())

  const promotionsOn = (ticket: string): string[] =>
    db
      .prepare('SELECT promotion_uuid FROM ticket_promotion WHERE ticket_uuid = ?')
      .all(ticket)
      .map((r: any) => r.promotion_uuid)

  it('a row owned by another ticket keeps its slot: no error, no row for this ticket', async () => {
    // Ticket T-other already holds the unique ticket_menu_item_uuid slot.
    db.prepare(
      `INSERT INTO ticket (uuid, id, location_group_uuid, status) VALUES ('T-other', 1, 'lg-1', 'COMPLETE')`,
    ).run()
    db.prepare(
      `INSERT INTO ticket (uuid, id, location_group_uuid, status) VALUES ('T1', 2, 'lg-1', 'INCOMPLETE')`,
    ).run()
    db.prepare(
      `INSERT INTO ticket_menu_item (uuid, ticket_uuid, menu_item_uuid, note) VALUES ('tmi-1', 'T-other', 'mi1', '')`,
    ).run()
    db.prepare(
      `INSERT INTO ticket_promotion (uuid, time_stamp, ticket_uuid, promotion_uuid, ticket_menu_item_uuid)
       VALUES ('tp-foreign', '2026-01-01T00:00:00.000Z', 'T-other', 'promoA', 'tmi-1')`,
    ).run()

    // Applying promoB to the same item from T1 must not throw: the DELETE is
    // scoped to T1 (so it cannot free the slot), and INSERT OR IGNORE swallows
    // the unique violation.
    await applyTicketLog(makeAdapter(db), log('log-1', 'T1', {
      promotion_uuid: 'promoB',
      ticket_menu_item_uuid: 'tmi-1',
    }, 2000))

    expect(promotionsOn('T1')).toEqual([])
    // The foreign row is untouched.
    expect(
      db.prepare('SELECT ticket_uuid FROM ticket_promotion WHERE uuid = ?').get('tp-foreign'),
    ).toEqual({ ticket_uuid: 'T-other' })
  })

  it('replace within one ticket still converges on exactly the last promotion', async () => {
    db.prepare(
      `INSERT INTO ticket (uuid, id, location_group_uuid, status) VALUES ('T1', 2, 'lg-1', 'INCOMPLETE')`,
    ).run()
    db.prepare(
      `INSERT INTO ticket_menu_item (uuid, ticket_uuid, menu_item_uuid, note) VALUES ('tmi-1', 'T1', 'mi1', '')`,
    ).run()

    await applyTicketLog(makeAdapter(db), log('log-1', 'T1', {
      promotion_uuid: 'promoA',
      ticket_menu_item_uuid: 'tmi-1',
    }, 2000))
    await applyTicketLog(makeAdapter(db), log('log-2', 'T1', {
      promotion_uuid: 'promoB',
      ticket_menu_item_uuid: 'tmi-1',
    }, 3000))

    expect(promotionsOn('T1')).toEqual(['promoB'])
  })
})
