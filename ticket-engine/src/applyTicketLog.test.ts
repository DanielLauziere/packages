/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { describe, it, expect, beforeEach } from 'vitest'
import { v5 as uuidv5 } from 'uuid'
import {
  applyTicketLog,
  applyLogsBatch,
  compareLogEntries,
  hasLogBeenApplied,
  handleAddPaymentLog,
  normalizePhone,
  type TicketLogEntry,
} from './applyTicketLog.js'
import type { DbAdapter } from './dbAdapter.js'
import { RETRY_BACKOFF_CAP_STEPS } from './consts.js'
import { isUuidV7, newUuidV7, uuidTimeLead } from './uuidv7.js'

class MockAdapter implements DbAdapter {
  runs: { sql: string; params?: any[] }[] = []
  queries: { sql: string; params?: any[] }[] = []
  queryResults: Record<string, any[]> = {}

  onQuery(sql: string, results: any[]) {
    this.queryResults[sql] = results
  }

  async run(sql: string, params?: any[]): Promise<void> {
    this.runs.push({ sql, params })
  }

  async query(sql: string, params?: any[]): Promise<any[]> {
    this.queries.push({ sql, params })
    const key = Object.keys(this.queryResults).find((k) => sql.includes(k))
    if (key) return this.queryResults[key]!
    return []
  }

  reset() {
    this.runs = []
    this.queries = []
    this.queryResults = {}
  }

  lastRun(): { sql: string; params?: any[] } {
    return this.runs[this.runs.length - 1]!
  }

  findRun(needle: string): { sql: string; params?: any[] } | undefined {
    return this.runs.find((r) => r.sql.includes(needle))
  }
}

function entry(overrides?: Partial<TicketLogEntry>): TicketLogEntry {
  return {
    uuid: 'log-001',
    ticket_uuid: 'ticket-001',
    location_group_uuid: 'lg-001',
    action: 'SET_TABLE',
    payload: {},
    time_stamp: 1700000000000,
    ...overrides,
  }
}

describe('normalizePhone', () => {
  it('strips non-digit characters', () => {
    expect(normalizePhone('(503) 555-1234', '503')).toBe('5035551234')
  })

  it('prepends country code when not present', () => {
    expect(normalizePhone('5551234', '503')).toBe('5035551234')
  })

  it('does not duplicate country code if already present', () => {
    expect(normalizePhone('5035551234', '503')).toBe('5035551234')
  })

  it('returns empty string for empty input', () => {
    expect(normalizePhone('', '503')).toBe('')
  })

  it('returns empty string for input with no digits', () => {
    expect(normalizePhone('abc', '503')).toBe('')
  })
})

describe('hasLogBeenApplied', () => {
  it('returns true when query returns a row', async () => {
    const adapter = new MockAdapter()
    adapter.onQuery('SELECT 1 FROM ticket_log_applied', [{ uuid: 'x' }])
    expect(await hasLogBeenApplied(adapter, 'some-uuid')).toBe(true)
  })

  it('returns false when query returns empty', async () => {
    const adapter = new MockAdapter()
    expect(await hasLogBeenApplied(adapter, 'some-uuid')).toBe(false)
  })
})

describe('handleAddPaymentLog', () => {
  let adapter: MockAdapter

  beforeEach(() => {
    adapter = new MockAdapter()
  })

  it('inserts ticket payment when payment exists', async () => {
    adapter.onQuery('SELECT 1 FROM payment', [{ uuid: 'pay-001' }])
    await handleAddPaymentLog(adapter, entry(), {
      payment_uuid: 'pay-001',
      price_whole: 10,
      price_hundredths: 50,
      code: 'CASH',
      complete: true,
    })
    const ins = adapter.findRun('INSERT INTO "ticket_payment"')
    expect(ins).toBeDefined()
    expect(ins!.params).toContain('pay-001')
    expect(ins!.params).toContain(10)
    expect(ins!.params).toContain(50)
    expect(ins!.params).toContain('CASH')
  })

  it('skips insert if ticketPayment already exists', async () => {
    adapter.onQuery('SELECT 1 FROM "ticket_payment"', [{ uuid: 'tp-001' }])
    await handleAddPaymentLog(adapter, entry(), {
      payment_uuid: 'pay-001',
      price_whole: 10,
      price_hundredths: 0,
      complete: false,
    })
    const ins = adapter.findRun('INSERT INTO "ticket_payment"')
    expect(ins).toBeUndefined()
  })

  it('dedup runs BEFORE the ref check: existing ticket_payment with a deleted payment ref returns early as success', async () => {
    // Divergence pin (dedup-before-ref-check order): the payment ref row is
    // gone, but the dedup row short-circuits — success, no MISSING_DEPENDENCY.
    adapter.onQuery('SELECT 1 FROM "ticket_payment"', [{ uuid: 'tp-001' }])
    adapter.onQuery('SELECT 1 FROM payment', [])
    await handleAddPaymentLog(adapter, entry(), {
      payment_uuid: 'pay-001',
      price_whole: 10,
      price_hundredths: 0,
      complete: false,
    })
    expect(adapter.findRun('INSERT INTO "ticket_payment"')).toBeUndefined()
    // The ref probe never ran (dedup returned first).
    expect(adapter.queries.some((q) => q.sql.includes('FROM payment'))).toBe(false)
  })

  it('throws MISSING_DEPENDENCY when payment not found', async () => {
    adapter.onQuery('SELECT 1 FROM payment', [])
    await expect(
      handleAddPaymentLog(adapter, entry(), {
        payment_uuid: 'pay-missing',
        price_whole: 10,
        price_hundredths: 0,
        complete: false,
      }),
    ).rejects.toThrow('MISSING_DEPENDENCY')
  })

  it('inserts payment without optional code', async () => {
    adapter.onQuery('SELECT 1 FROM payment', [{ uuid: 'pay-001' }])
    await handleAddPaymentLog(adapter, entry(), {
      payment_uuid: 'pay-001',
      price_whole: 5,
      price_hundredths: 0,
      complete: true,
    })
    const ins = adapter.findRun('INSERT INTO "ticket_payment"')
    expect(ins!.params).toContain(null)
    expect(ins!.params).toContain(1)
  })

  it('ensures ticket exists before inserting payment', async () => {
    adapter.onQuery('SELECT 1 FROM payment', [{ uuid: 'pay-001' }])
    await handleAddPaymentLog(adapter, entry(), {
      payment_uuid: 'pay-001',
      price_whole: 10,
      price_hundredths: 0,
      complete: true,
    })
    const ticketInsert = adapter.findRun('INSERT INTO "ticket"')
    expect(ticketInsert).toBeDefined()
  })
})

describe('applyTicketLog', () => {
  let adapter: MockAdapter

  beforeEach(() => {
    adapter = new MockAdapter()
  })

  describe('SET_TABLE', () => {
    it('ensures ticket exists and updates table_uuid', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM dining_table', [{ uuid: 'table-001' }])
      await applyTicketLog(adapter, entry({ payload: { table_uuid: 'table-001' } }))
      const update = adapter.findRun('UPDATE "ticket" SET table_uuid')
      expect(update).toBeDefined()
      expect(update!.params).toContain('table-001')
    })

    it('throws MISSING_DEPENDENCY when table uuid not found', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await expect(
        applyTicketLog(adapter, entry({ payload: { table_uuid: 'missing-table' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })

    // Both engines agree: '' is treated like null for FK uuid payloads.
    it('empty-string table_uuid skips the FK probe and writes NULL', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ payload: { table_uuid: '' } }))
      expect(adapter.queries.some((q) => q.sql.includes('FROM dining_table'))).toBe(false)
      const update = adapter.findRun('UPDATE "ticket" SET table_uuid')
      expect(update).toBeDefined()
      expect(update!.params![0]).toBeNull()
    })

    it('null table_uuid skips the FK probe and writes NULL', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ payload: { table_uuid: null } }))
      expect(adapter.queries.some((q) => q.sql.includes('FROM dining_table'))).toBe(false)
      const update = adapter.findRun('UPDATE "ticket" SET table_uuid')
      expect(update).toBeDefined()
      expect(update!.params![0]).toBeNull()
    })
  })

  describe('SET_GUEST', () => {
    it('creates guest with email when @ in username', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT uuid FROM guest', [{ uuid: 'guest-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_GUEST', payload: { guest_user_name: 'user@example.com' } }))
      const update = adapter.findRun('UPDATE ticket SET guest_uuid')
      expect(update).toBeDefined()
      expect(update!.params).toContain('guest-001')
    })

    it('normalizes phone when digits in username', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT c."phonecode"', [{ phoneCode: '503' }])
      adapter.onQuery('SELECT uuid FROM guest', [{ uuid: 'guest-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_GUEST', payload: { guest_user_name: '5551234' } }))
      const insert = adapter.findRun('INSERT INTO guest')
      expect(insert).toBeDefined()
      expect(insert!.params).toContain('5035551234')
    })

    it('does nothing when guest_user_name is empty', async () => {
      await applyTicketLog(adapter, entry({ action: 'SET_GUEST', payload: { guest_user_name: '' } }))
      expect(adapter.runs.length).toBe(0)
    })

    it('falls back to country code 503 when no locationGroup found', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT uuid FROM guest', [{ uuid: 'guest-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_GUEST', payload: { guest_user_name: '5551234' } }))
      const insert = adapter.findRun('INSERT INTO guest')
      expect(insert!.params).toContain('5035551234')
    })

    it('derives the guest uuid deterministically from the canonical (trim+lower) username', async () => {
      const DNS_NS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT uuid FROM guest', [{ uuid: 'guest-001' }])
      // Mixed case + surrounding whitespace must canonicalize to 'user@domain.com'
      // and the uuid must be sha1(namespace || username) (RFC 4122 §4.3) — NOT
      // plain uuidv5(). Seeded by the Go getGuestUUID golden vector.
      await applyTicketLog(adapter, entry({ action: 'SET_GUEST', payload: { guest_user_name: '  User@Domain.Com  ' } }))
      const insert = adapter.findRun('INSERT INTO guest')
      expect(insert).toBeDefined()
      expect(insert!.params[0]).toBe('2a369f48-9bf8-5626-a79a-f6bbc7257307')
      expect(insert!.params[0]).not.toBe(uuidv5('User@Domain.Com', DNS_NS))
    })

    it('guest uuid is sha1(namespace || username): SHA-1 RFC 4122 §4.3, case-insensitive name', async () => {
      const DNS_NS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
      const cases: { name: string; want: string }[] = [
        { name: 'user@domain.com', want: '2a369f48-9bf8-5626-a79a-f6bbc7257307' },
        { name: 'User@Domain.Com', want: '2a369f48-9bf8-5626-a79a-f6bbc7257307' },
        // Digit names normalize to E.164 first (both engines): userName becomes
        // '5035551234', so the uuid is uuidv5 of the NORMALIZED name — matching
        // Go getGuestUUID(normalized userName).
        { name: '5551234', want: uuidv5('5035551234', DNS_NS) },
        { name: 'Dani', want: '39f9298e-56be-50c7-b21f-c9b608f4e065' },
      ]
      for (const c of cases) {
        // findRun returns the FIRST recorded insert — reset per case so
        // iterations don't assert against a previous case's run.
        adapter.reset()
        adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
        adapter.onQuery('SELECT uuid FROM guest', [{ uuid: 'guest-001' }])
        await applyTicketLog(adapter, entry({ action: 'SET_GUEST', payload: { guest_user_name: c.name } }))
        const insert = adapter.findRun('INSERT INTO guest')
        expect(insert).toBeDefined()
        expect(insert!.params[0]).toBe(c.want)
      }
    })
  })

  describe('SET_FULFILLMENT', () => {
    it('ensures ticket exists and updates fulfillment_uuid', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM fulfillment', [{ uuid: 'ful-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_FULFILLMENT', payload: { fulfillment_uuid: 'ful-001' } }))
      const update = adapter.findRun('UPDATE ticket SET fulfillment_uuid')
      expect(update).toBeDefined()
      expect(update!.params).toContain('ful-001')
    })

    it('throws MISSING_DEPENDENCY when fulfillment not found', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await expect(
        applyTicketLog(adapter, entry({ action: 'SET_FULFILLMENT', payload: { fulfillment_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })

    // Both engines agree: '' is treated like null for FK uuid payloads.
    it('empty-string fulfillment_uuid skips the FK probe and writes NULL', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_FULFILLMENT', payload: { fulfillment_uuid: '' } }))
      expect(adapter.queries.some((q) => q.sql.includes('FROM fulfillment'))).toBe(false)
      const update = adapter.findRun('UPDATE ticket SET fulfillment_uuid')
      expect(update).toBeDefined()
      expect(update!.params![0]).toBeNull()
    })

    it('null fulfillment_uuid skips the FK probe and writes NULL', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_FULFILLMENT', payload: { fulfillment_uuid: null } }))
      expect(adapter.queries.some((q) => q.sql.includes('FROM fulfillment'))).toBe(false)
      const update = adapter.findRun('UPDATE ticket SET fulfillment_uuid')
      expect(update).toBeDefined()
      expect(update!.params![0]).toBeNull()
    })
  })

  describe('SET_ANONYMOUS_ADDRESS', () => {
    it('updates anonymous address', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_ANONYMOUS_ADDRESS', payload: { address: '123 Main St' } }))
      const update = adapter.findRun('UPDATE "ticket" SET anonymous_address')
      expect(update).toBeDefined()
      expect(update!.params).toContain('123 Main St')
    })
  })

  describe('ADD_ITEM', () => {
    it('inserts ticket menu item when menuItem exists', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM menu_item', [{ uuid: 'mi-001' }])
      await applyTicketLog(adapter, entry({ action: 'ADD_ITEM', payload: { menu_item_uuid: 'mi-001' } }))
      const insert = adapter.findRun('INSERT OR IGNORE INTO ticket_menu_item')
      expect(insert).toBeDefined()
      expect(insert!.params).toContain('mi-001')
    })

    it('throws MISSING_DEPENDENCY when menuItem not found', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await expect(
        applyTicketLog(adapter, entry({ action: 'ADD_ITEM', payload: { menu_item_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })
  })

  describe('REMOVE_ITEM', () => {
    it('deletes ticketMenuItem and cascades', async () => {
      adapter.onQuery('SELECT 1 FROM ticket_menu_item', [{ uuid: 'tmi-001' }])
      await applyTicketLog(adapter, entry({ action: 'REMOVE_ITEM', payload: { ticket_menu_item_uuid: 'tmi-001' } }))
      expect(adapter.findRun('DELETE FROM "ticket_menu_item_modifier"')).toBeDefined()
      expect(adapter.findRun('DELETE FROM "ticket_promotion"')).toBeDefined()
      expect(adapter.findRun('DELETE FROM "ticket_menu_item" WHERE uuid')).toBeDefined()
    })

    it('ensures ticket exists (E: mirrors Go unconditional create)', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'REMOVE_ITEM', payload: { ticket_menu_item_uuid: 'tmi-missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
      expect(adapter.findRun('INSERT INTO "ticket"')).toBeDefined()
    })

    it('throws MISSING_DEPENDENCY when ticketMenuItem not found (retry, don\'t skip)', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'REMOVE_ITEM', payload: { ticket_menu_item_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })
  })

  describe('SET_ITEM_NOTE', () => {
    it('updates note when ticketMenuItem exists', async () => {
      adapter.onQuery('SELECT 1 FROM ticket_menu_item', [{ uuid: 'tmi-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_ITEM_NOTE', payload: { ticket_menu_item_uuid: 'tmi-001', note: 'no onions' } }))
      const update = adapter.findRun('UPDATE ticket_menu_item SET note')
      expect(update).toBeDefined()
      expect(update!.params).toContain('no onions')
    })

    it('ensures ticket exists (E: mirrors Go unconditional create)', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'SET_ITEM_NOTE', payload: { ticket_menu_item_uuid: 'missing', note: 'x' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
      expect(adapter.findRun('INSERT INTO "ticket"')).toBeDefined()
    })

    it('throws MISSING_DEPENDENCY when ticketMenuItem not found', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'SET_ITEM_NOTE', payload: { ticket_menu_item_uuid: 'missing', note: 'x' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })
  })

  describe('ADD_MODIFIER', () => {
    it('inserts modifier when dependencies exist', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM ticket_menu_item', [{ uuid: 'tmi-001' }])
      adapter.onQuery('SELECT 1 FROM modifier', [{ uuid: 'mod-001' }])
      await applyTicketLog(adapter, entry({ action: 'ADD_MODIFIER', payload: { ticket_menu_item_uuid: 'tmi-001', modifier_uuid: 'mod-001' } }))
      const insert = adapter.findRun('INSERT OR IGNORE INTO "ticket_menu_item_modifier"')
      expect(insert).toBeDefined()
      expect(insert!.params).toContain('tmi-001')
      expect(insert!.params).toContain('mod-001')
    })

    it('throws when ticketMenuItem missing', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await expect(
        applyTicketLog(adapter, entry({ action: 'ADD_MODIFIER', payload: { ticket_menu_item_uuid: 'missing', modifier_uuid: 'mod-001' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })

    it('throws when modifier missing', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM ticket_menu_item', [{ uuid: 'tmi-001' }])
      await expect(
        applyTicketLog(adapter, entry({ action: 'ADD_MODIFIER', payload: { ticket_menu_item_uuid: 'tmi-001', modifier_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })
  })

  describe('REMOVE_MODIFIER', () => {
    it('deletes ticketMenuItemModifier', async () => {
      adapter.onQuery('SELECT 1 FROM ticket_menu_item_modifier', [{ uuid: 'tmm-001' }])
      await applyTicketLog(adapter, entry({ action: 'REMOVE_MODIFIER', payload: { ticket_menu_item_modifier_uuid: 'tmm-001' } }))
      const del = adapter.findRun('DELETE FROM "ticket_menu_item_modifier"')
      expect(del).toBeDefined()
      expect(del!.params).toContain('tmm-001')
    })

    it('ensures ticket exists (E: mirrors Go unconditional create)', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'REMOVE_MODIFIER', payload: { ticket_menu_item_modifier_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
      expect(adapter.findRun('INSERT INTO "ticket"')).toBeDefined()
    })

    it('throws MISSING_DEPENDENCY when modifier not found (retry, don\'t skip)', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'REMOVE_MODIFIER', payload: { ticket_menu_item_modifier_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })
  })

  describe('APPLY_PROMOTION', () => {
    it('inserts item-level promotion and replaces existing', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM ticket_menu_item', [{ uuid: 'tmi-001' }])
      adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: 'promo-001' }])
      await applyTicketLog(adapter, entry({ action: 'APPLY_PROMOTION', payload: { promotion_uuid: 'promo-001', ticket_menu_item_uuid: 'tmi-001' } }))
      const del = adapter.findRun('DELETE FROM "ticket_promotion" WHERE ticket_uuid')
      expect(del).toBeDefined()
      expect(del!.params).toContain('tmi-001')
      const insert = adapter.findRun('INSERT OR IGNORE INTO "ticket_promotion"')
      expect(insert).toBeDefined()
    })

    it('skips duplicate itemless promotion', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: 'promo-001' }])
      adapter.onQuery('SELECT uuid FROM "ticket_promotion"', [{ uuid: 'existing-tp' }])
      await applyTicketLog(adapter, entry({ action: 'APPLY_PROMOTION', payload: { promotion_uuid: 'promo-001' } }))
      const insert = adapter.findRun('INSERT OR IGNORE INTO "ticket_promotion"')
      expect(insert).toBeUndefined()
    })

    it('throws when promotion not found', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await expect(
        applyTicketLog(adapter, entry({ action: 'APPLY_PROMOTION', payload: { promotion_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })

    it('item-level APPLY_PROMOTION with a valid promotion but missing ticket_menu_item throws MISSING_DEPENDENCY', async () => {
      // Pins the TS side of the Risk 5 gap-2 divergence: the item FK gate
      // fires before any write even though the promotion ref row exists.
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: 'promo-001' }])
      await expect(
        applyTicketLog(adapter, entry({ action: 'APPLY_PROMOTION', payload: { promotion_uuid: 'promo-001', ticket_menu_item_uuid: 'tmi-missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
      // No partial write: neither the item-level replace nor the insert ran.
      expect(adapter.findRun('DELETE FROM "ticket_promotion"')).toBeUndefined()
      expect(adapter.findRun('INSERT OR IGNORE INTO "ticket_promotion"')).toBeUndefined()
    })

    it('treats an empty ticket_menu_item_uuid as the itemless path (writes NULL)', async () => {
      // ''-FK contract parity with Go: an empty item uuid means itemless —
      // no item probe, no item-level DELETE, and the row gets NULL (not '').
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: 'promo-001' }])
      await applyTicketLog(adapter, entry({ action: 'APPLY_PROMOTION', payload: { promotion_uuid: 'promo-001', ticket_menu_item_uuid: '' } }))
      expect(adapter.findRun('DELETE FROM "ticket_promotion"')).toBeUndefined()
      const insert = adapter.findRun('INSERT OR IGNORE INTO "ticket_promotion"')
      expect(insert).toBeDefined()
      expect(insert!.params[insert!.params.length - 1]).toBeNull()
    })
  })

  describe('REMOVE_PROMOTION', () => {
    it('deletes ticketPromotion', async () => {
      adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: 'promo-001' }])
      await applyTicketLog(adapter, entry({ action: 'REMOVE_PROMOTION', payload: { promotion_uuid: 'promo-001' } }))
      const del = adapter.findRun('DELETE FROM "ticket_promotion"')
      expect(del).toBeDefined()
      expect(del!.params).toContain('promo-001')
    })

    it('ensures ticket exists (E: mirrors Go unconditional create)', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'REMOVE_PROMOTION', payload: { promotion_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
      expect(adapter.findRun('INSERT INTO "ticket"')).toBeDefined()
    })

    it('throws when promotion not found', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'REMOVE_PROMOTION', payload: { promotion_uuid: 'missing' } })),
      ).rejects.toThrow('MISSING_DEPENDENCY')
    })
  })

  describe('ADD_PAYMENT', () => {
    it('delegates to handleAddPaymentLog', async () => {
      adapter.onQuery('SELECT 1 FROM payment', [{ uuid: 'pay-001' }])
      await applyTicketLog(adapter, entry({ action: 'ADD_PAYMENT', payload: { payment_uuid: 'pay-001', price_whole: 10, price_hundredths: 0, complete: true } }))
      const insert = adapter.findRun('INSERT INTO "ticket_payment"')
      expect(insert).toBeDefined()
    })
  })

  describe('SET_STATUS', () => {
    it('SET_STATUS_COMPLETE updates status', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_STATUS_COMPLETE' }))
      const update = adapter.findRun("SET status = 'COMPLETE'")
      expect(update).toBeDefined()
    })

    it('SET_STATUS_ACCEPTED updates status', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_STATUS_ACCEPTED' }))
      const update = adapter.findRun("SET status = 'ACCEPTED'")
      expect(update).toBeDefined()
    })

    it('SET_STATUS_READY updates status', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_STATUS_READY' }))
      const update = adapter.findRun("SET status = 'READY'")
      expect(update).toBeDefined()
    })

    it('SET_STATUS_PAID updates status', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'SET_STATUS_PAID' }))
      const update = adapter.findRun("SET status = 'PAID'")
      expect(update).toBeDefined()
    })
  })

  describe('PRINT actions', () => {
    for (const action of ['PRINT_SUCCESS', 'PRINT_PASS', 'PRINT_REQUEST', 'PRINT_REASSIGN', 'PRINT_FAILED']) {
      it(`${action} applies without mutating ticket state or writing a print cache`, async () => {
        await applyTicketLog(adapter, entry({ action, payload: { to: 'admin-b' } }))
        expect(adapter.findRun('SET status')).toBeUndefined()
        expect(adapter.findRun('SET table_uuid')).toBeUndefined()
        expect(adapter.findRun('UPDATE ticket_menu_item')).toBeUndefined()
        expect(adapter.findRun('print_record')).toBeUndefined()
      })

      it(`${action} implicitly creates the missing ticket (tier-13 ensureTicketExists)`, async () => {
        // No SELECT mock → the probe finds no ticket → the INSERT must run
        // (mirrors the device-seed tests' assertion at the same path).
        await applyTicketLog(adapter, entry({ action }))
        const ins = adapter.findRun('INSERT INTO "ticket"')
        expect(ins).toBeDefined()
        expect(ins!.params).toContain('ticket-001')
        expect(ins!.params).toContain(entry().time_stamp)
        // The creating device rides the row payload, never a ticket column.
        expect(ins!.sql).not.toContain('device_uuid')
        expect(adapter.findRun('UPDATE "ticket" SET device_uuid')).toBeUndefined()
      })
    }

    it('a PRINT row on an existing ticket runs the time_stamp min-reduce guard (LWW forward only)', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(adapter, entry({ action: 'PRINT_PASS' }))
      const bump = adapter.findRun('UPDATE "ticket" SET time_stamp')
      expect(bump).toBeDefined()
      // Forward-only guard: an older PRINT row never rewinds the ticket.
      expect(bump!.sql).toContain('AND ? < time_stamp')
      expect(bump!.params).toEqual([entry().time_stamp, 'ticket-001', entry().time_stamp])
      // Existing row: created once (by an earlier apply), never re-created.
      expect(adapter.findRun('INSERT INTO "ticket"')).toBeUndefined()
      // Tier 13 is ensureTicketExists-only — no status/field writes.
      expect(adapter.findRun('SET status')).toBeUndefined()
      expect(adapter.findRun('SET table_uuid')).toBeUndefined()
    })
  })

  describe('unknown action', () => {
    it('throws UNKNOWN_ACTION so the log backs off instead of being stamped applied', async () => {
      await expect(
        applyTicketLog(adapter, entry({ action: 'UNKNOWN_ACTION' })),
      ).rejects.toThrow('UNKNOWN_ACTION')
      // Mirror of Go: the log is NOT marked applied; it stays unapplied
      // (time_stamp NULL) and is retried each cycle until the cutoff prunes it.
      expect(adapter.findRun('UPDATE "ticket_log_applied"')).toBeUndefined()
      // No side effects before the throw: the switch's default runs before
      // ensureTicketExists, so an unknown action must never create a phantom
      // ticket row (the Go engine rejects before its implicit creation too).
      expect(adapter.findRun('INSERT INTO "ticket"')).toBeUndefined()
      expect(adapter.findRun('SET time_stamp')).toBeUndefined()
    })
  })

  // Backlog item 4: the creating device rides the first row's payload; the
  // print chain's chain[0] seed comes from CHAIN_SEED_SQL. No ticket column.
  describe('device seed (payload-only, no ticket column)', () => {
    it('implicit creation does NOT write a device column (payload-only, item 4)', async () => {
      // The creating device rides the row's payload (`payload.device_id`),
      // not a ticket column — the seed comes from CHAIN_SEED_SQL.
      await applyTicketLog(
        adapter,
        entry({
          action: 'SET_ANONYMOUS_ADDRESS',
          payload: { anonymous_address: 'x', device_id: 'dev-7' },
        }),
      )
      const ins = adapter.findRun('INSERT INTO "ticket"')
      expect(ins).toBeDefined()
      expect(ins!.sql).not.toContain('device_uuid')
      expect(adapter.findRun('UPDATE "ticket" SET device_uuid')).toBeUndefined()
    })

    it('an existing ticket row is never patched with a device column', async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      await applyTicketLog(
        adapter,
        entry({
          action: 'SET_ANONYMOUS_ADDRESS',
          payload: { anonymous_address: 'x', device_id: 'dev-7' },
        }),
      )
      // Only the time_stamp bump runs on the existing row.
      expect(adapter.findRun('UPDATE "ticket" SET device_uuid')).toBeUndefined()
      expect(adapter.findRun('UPDATE "ticket" SET time_stamp')).toBeDefined()
    })

    it('rows without a device (guest/legacy) still create the ticket', async () => {
      await applyTicketLog(
        adapter,
        entry({
          action: 'SET_ANONYMOUS_ADDRESS',
          payload: { anonymous_address: 'x' },
        }),
      )
      const ins = adapter.findRun('INSERT INTO "ticket"')
      expect(ins).toBeDefined()
      expect(ins!.sql).not.toContain('device_uuid')
    })
  })
})

describe('applyLogsBatch', () => {
  let adapter: MockAdapter

  beforeEach(() => {
    adapter = new MockAdapter()
  })

  it('returns zeros for empty logs', async () => {
    const result = await applyLogsBatch(adapter, [])
    expect(result).toEqual({ applied: 0, skipped: 0, errors: [] })
  })

  it('applies sorted logs in priority order', async () => {
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    adapter.onQuery('SELECT 1 FROM menu_item', [{ uuid: 'mi-001' }])
    adapter.onQuery('SELECT 1 FROM payment', [{ uuid: 'pay-001' }])
    const logs: TicketLogEntry[] = [
      { uuid: 'log-3', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'ADD_ITEM', payload: { menu_item_uuid: 'mi-001' }, time_stamp: 1 },
      { uuid: 'log-1', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'SET_TABLE', payload: { table_uuid: 'table-001' }, time_stamp: 2 },
      { uuid: 'log-5', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'ADD_PAYMENT', payload: { payment_uuid: 'pay-001', price_whole: 10, price_hundredths: 0, complete: true }, time_stamp: 3 },
    ]
    adapter.onQuery('SELECT 1 FROM dining_table', [{ uuid: 'table-001' }])
    adapter.onQuery('SELECT 1 FROM menu_item', [{ uuid: 'mi-001' }])
    adapter.onQuery('SELECT 1 FROM payment', [{ uuid: 'pay-001' }])
    const result = await applyLogsBatch(adapter, logs)
    expect(result.applied).toBe(3)
    expect(result.skipped).toBe(0)
    expect(result.errors).toHaveLength(0)

    // Order matters for convergence: the claims must be made in priority-tier
    // order (SET_TABLE=0, ADD_ITEM=1, ADD_PAYMENT=8) regardless of arrival.
    const claims = adapter.runs
      .filter((r) => r.sql.includes('INSERT OR IGNORE INTO "ticket_log_applied"'))
      .map((r) => r.params![0])
    expect(claims).toEqual(['log-1', 'log-3', 'log-5'])
  })

  it('ties at equal priority break by time_stamp then uuid', async () => {
    // Same tier (ADD_ITEM, priority 1): earlier time_stamp first, then uuid.
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    adapter.onQuery('SELECT 1 FROM menu_item', [{ uuid: 'mi-001' }])
    const logs: TicketLogEntry[] = [
      { uuid: 'b-2', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'ADD_ITEM', payload: { menu_item_uuid: 'mi-001' }, time_stamp: 100 },
      { uuid: 'a-1', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'ADD_ITEM', payload: { menu_item_uuid: 'mi-001' }, time_stamp: 100 },
    ]
    const result = await applyLogsBatch(adapter, logs)
    expect(result.applied).toBe(2)
    const claims = adapter.runs
      .filter((r) => r.sql.includes('INSERT OR IGNORE INTO "ticket_log_applied"'))
      .map((r) => r.params![0])
    expect(claims).toEqual(['a-1', 'b-2'])
  })

  for (const action of ['PRINT_SUCCESS', 'PRINT_PASS', 'PRINT_REQUEST', 'PRINT_REASSIGN', 'PRINT_FAILED']) {
    it(`PRINT actions sort last (tier 13) after status actions — ${action}`, async () => {
      adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
      adapter.onQuery('SELECT action, payload', [])
      adapter.onQuery('SELECT admin_uuid FROM ticket', [{ admin_uuid: 'admin-a' }])
      const logs: TicketLogEntry[] = [
        entry({ uuid: 'p-1', action, payload: {}, time_stamp: 1 }),
        entry({ uuid: 's-1', action: 'SET_STATUS_COMPLETE', payload: {}, time_stamp: 2 }),
      ]
      const result = await applyLogsBatch(adapter, logs)
      expect(result.applied).toBe(2)
      expect(result.errors).toHaveLength(0)
      const claims = adapter.runs
        .filter((r) => r.sql.includes('INSERT OR IGNORE INTO "ticket_log_applied"'))
        .map((r) => r.params![0])
      expect(claims).toEqual(['s-1', 'p-1'])
    })
  }

  it('skips already-applied logs', async () => {
    adapter.onQuery('SELECT 1 FROM ticket_log_applied', [{ uuid: 'log-001' }])
    const result = await applyLogsBatch(adapter, [entry()])
    // hasLogBeenApplied returns true → skipped
    expect(result.applied).toBe(0)
    expect(result.skipped).toBe(1)
  })

  it('skips logs that throw MISSING_DEPENDENCY and parks them with backoff', async () => {
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    const result = await applyLogsBatch(adapter, [entry({ payload: { table_uuid: 'missing-table' } })])
    expect(result.applied).toBe(0)
    expect(result.skipped).toBe(1)
    expect(result.errors).toEqual([])

    // Risk 3 gap 9: the claim row must get failLog's backoff (retry_count
    // bumped, next_retry_at set) — a bare claim would hot re-fetch forever.
    const fail = adapter.findRun('UPDATE "ticket_log_applied" SET retry_count')
    expect(fail).toBeDefined()
    expect(fail!.params).toEqual([expect.any(Number), RETRY_BACKOFF_CAP_STEPS, 'MISSING_DEPENDENCY', 'log-001'])
    // Still unapplied: markLogApplied must NOT have stamped time_stamp.
    expect(adapter.findRun('UPDATE "ticket_log_applied" SET time_stamp')).toBeUndefined()
  })

  it('catches errors and returns them', async () => {
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    // Force a non-MISSING_DEPENDENCY error by having adapter.query throw
    adapter.query = async () => { throw new Error('DB_ERROR') }
    const result = await applyLogsBatch(adapter, [entry()])
    expect(result.applied).toBe(0)
    expect(result.skipped).toBe(0)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]!.entry.uuid).toBe('log-001')
  })

  it('marks failed logs for retry with linear backoff (failLog contract)', async () => {
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    const result = await applyLogsBatch(adapter, [entry({ action: 'ADD_ITEM', payload: { menu_item_uuid: 'mi-001' } })])
    // menu_item missing → MISSING_DEPENDENCY → skipped (not marked applied),
    // with failLog backoff written so the claim row parks instead of hot-looping.
    expect(result.applied).toBe(0)
    expect(result.skipped).toBe(1)

    const claim = adapter.findRun('INSERT OR IGNORE INTO "ticket_log_applied"')
    // claim row exists with retry_count 0 and a NULL time_stamp (not applied)
    // — the retry-contract probe: fetch-unapplied looks for time_stamp IS NULL.
    expect(claim).toBeDefined()

    // Backoff state written on the MD path too (retry_count bumped,
    // next_retry_at scheduled, last_error recorded).
    const fail = adapter.findRun('UPDATE "ticket_log_applied" SET retry_count')
    expect(fail).toBeDefined()
    expect(fail!.params).toEqual([expect.any(Number), RETRY_BACKOFF_CAP_STEPS, 'MISSING_DEPENDENCY', 'log-001'])
    expect(adapter.findRun('UPDATE "ticket_log_applied" SET time_stamp')).toBeUndefined()
  })

  it('error isolation: one failing log never blocks the others (rule 7)', async () => {
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    adapter.onQuery('SELECT 1 FROM dining_table', [{ uuid: 'table-001' }])
    const logs: TicketLogEntry[] = [
      // Both logs in the batch; the second fails mid-apply with a hard (non
      // MISSING_DEPENDENCY) error. The batch must still apply the first.
      { uuid: 'ok-1', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'SET_TABLE', payload: { table_uuid: 'table-001' }, time_stamp: 1 },
      { uuid: 'bad-2', ticket_uuid: 'ticket-001', location_group_uuid: 'lg-001', action: 'ADD_ITEM', payload: { menu_item_uuid: 'mi-001' }, time_stamp: 2 },
    ]
    const originalQuery = adapter.query.bind(adapter)
    // Throw on the SECOND ensureTicketExists probe (bad-2's) — a genuine DB error
    // inside the transaction, distinct from MISSING_DEPENDENCY.
    let ticketProbes = 0
    adapter.query = async (sql: string, params?: any[]) => {
      if (sql.includes('FROM ticket WHERE uuid') && ++ticketProbes > 1) throw new Error('DB_ERROR')
      return originalQuery(sql, params)
    }
    const result = await applyLogsBatch(adapter, logs)
    expect(result.applied).toBe(1)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]!.entry.uuid).toBe('bad-2')
    // The failed log is recorded for retry (failLog), not silently dropped.
    const fail = adapter.findRun('UPDATE "ticket_log_applied" SET retry_count')
    expect(fail).toBeDefined()
    expect(fail!.params).toContain('bad-2')
  })
})

describe('compareLogEntries (exported sort contract — applyLogsBatch/applyTicketGroup parity)', () => {
  const e = (action: string, time_stamp: number | null, uuid: string) => ({ action, time_stamp, uuid })

  it('orders by action priority first (guards/status before content writes)', () => {
    // SET_TABLE (0) must precede SET_STATUS_PAID (12) regardless of timestamps
    // — same order for-scraped replay as a from-scratch sorted replay.
    expect(compareLogEntries(e('SET_STATUS_PAID', 1, 'a'), e('SET_TABLE', 9999, 'z'))).toBeGreaterThan(0)
    expect(compareLogEntries(e('SET_TABLE', 9999, 'z'), e('SET_STATUS_PAID', 1, 'a'))).toBeLessThan(0)
  })

  it('unknown actions sort last (priority 999)', () => {
    expect(compareLogEntries(e('TOTALLY_UNKNOWN', 1, 'a'), e('PRINT_SUCCESS', 9999, 'a'))).toBeGreaterThan(0)
    expect(compareLogEntries(e('PRINT_SUCCESS', 1, 'a'), e('TOTALLY_UNKNOWN', 9999, 'a'))).toBeLessThan(0)
  })

  it('same priority: earlier time_stamp first (LWW applies old → new)', () => {
    expect(compareLogEntries(e('ADD_ITEM', 100, 'b'), e('ADD_ITEM', 200, 'a'))).toBeLessThan(0)
    expect(compareLogEntries(e('ADD_ITEM', 200, 'a'), e('ADD_ITEM', 100, 'b'))).toBeGreaterThan(0)
  })

  it('null time_stamp sorts as 0 (before any real timestamp)', () => {
    expect(compareLogEntries(e('ADD_ITEM', null, 'a'), e('ADD_ITEM', 1, 'a'))).toBeLessThan(0)
  })

  it('same priority + timestamp: uuid ascending (stable tie-break)', () => {
    expect(compareLogEntries(e('ADD_ITEM', 100, 'a'), e('ADD_ITEM', 100, 'b'))).toBeLessThan(0)
    expect(compareLogEntries(e('ADD_ITEM', 100, 'b'), e('ADD_ITEM', 100, 'a'))).toBeGreaterThan(0)
  })

  it('identical entries compare 0', () => {
    expect(compareLogEntries(e('ADD_ITEM', 100, 'same'), e('ADD_ITEM', 100, 'same'))).toBe(0)
  })
})

// Regression pin for the cross-device divergence: the compact wire flattens
// every row of a ticket group onto the SAME group time, so when two
// same-family writes (SET_TABLE here) land in one catch-up pass the guard's
// only ordering signal is the uuid (`tl.time_stamp = ? AND tl.uuid > ?`).
// Random v4 uuids made that a ~50/50 coin flip — one device folded to the
// older table and diverged permanently. uuidv7 embeds the minted stamp, so
// uuid order == mint order and BOTH arrival orders fold to the later write.
describe('equal-stamp LWW fold (uuidv7 ordering — divergence regression)', () => {
  const STAMP = 1765300000000

  /** MockAdapter whose guard query evaluates `tl.uuid > ?` for real against
   *  the applied set (same-priority family — SET_TABLE vs SET_TABLE), instead
   *  of returning a canned row. Everything else falls through to MockAdapter. */
  function foldAdapter(applied: TicketLogEntry[]): MockAdapter {
    const a = new MockAdapter()
    a.onQuery('SELECT uuid FROM ticket', [{ uuid: 'ticket-001' }])
    a.onQuery('SELECT 1 FROM dining_table', [{ uuid: 'table-001' }])
    const base = a.query.bind(a)
    a.query = async (sql: string, params: any[] = []) => {
      if (sql.includes('INNER JOIN ticket_log_applied') && sql.includes('tl.uuid > ?')) {
        const familySql = sql.match(/tl\.action IN \(([^)]*)\)/)?.[1] ?? ''
        const n = familySql.split(',').length
        const family = params.slice(2, 2 + n)
        const ts = params[4 + n] as number
        const uuid = params[6 + n] as string
        const hit = applied.some(
          (s) =>
            family.includes(s.action) &&
            (s.time_stamp! > ts ||
              (s.time_stamp === ts && s.uuid > uuid)),
        )
        return hit ? [{ hit: 1 }] : []
      }
      return base(sql, params)
    }
    return a
  }

  const early = entry({ uuid: newUuidV7(STAMP), time_stamp: STAMP, payload: { table_uuid: 'table-001' } })
  const late = entry({ uuid: newUuidV7(STAMP + 50), time_stamp: STAMP, payload: { table_uuid: 'table-002' } })

  it('uuidv7 lead bytes embed the stamp (the invariant this test relies on)', () => {
    expect(early.uuid < late.uuid).toBe(true)
    expect(uuidTimeLead(early.uuid)).toBe(STAMP.toString(16).padStart(12, '0'))
    expect(isUuidV7(early.uuid)).toBe(true)
  })

  async function runOrder(order: TicketLogEntry[]): Promise<string | undefined> {
    const applied: TicketLogEntry[] = []
    const adapter = foldAdapter(applied)
    for (const e of order) {
      await applyTicketLog(adapter, e)
      applied.push(e)
    }
    const updates = adapter.runs.filter((r) => r.sql.includes('UPDATE "ticket" SET table_uuid'))
    return updates[updates.length - 1]?.params?.[0]
  }

  it('early-then-late: the later SET_TABLE wins', async () => {
    expect(await runOrder([early, late])).toBe('table-002')
  })

  it('late-then-early: the earlier SET_TABLE is superseded — later still wins', async () => {
    const applied: TicketLogEntry[] = []
    const adapter = foldAdapter(applied)
    await applyTicketLog(adapter, late)
    applied.push(late)
    await applyTicketLog(adapter, early)
    const updates = adapter.runs.filter((r) => r.sql.includes('UPDATE "ticket" SET table_uuid'))
    // The later write applied first; the earlier one must write NOTHING.
    expect(updates).toHaveLength(1)
    expect(updates[0]!.params![0]).toBe('table-002')
  })
})
