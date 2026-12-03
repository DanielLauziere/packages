/**
 * Loyalty — itemless reward: 2,000 points for $5.00 off the whole ticket.
 *
 * This is the end-to-end contract for one concrete reward shape:
 *
 *   type = REWARD, itemless = true, points_required = 2000,
 *   promotion_is_percentage = false, discount_whole = 5
 *
 * It is deliberately narrower than calculateLocationTickets.test.ts: those
 * tests pin each rule in isolation, this suite pins the *scenario* the
 * product team describes — "a $5 itemless reward that costs 2,000 points".
 *
 * Both clients consume this engine, so every assertion here is the shared
 * source of truth for the web admin, the guest app and the RN app.
 */

import { describe, it, expect } from 'vitest'
import { calculateLocationTickets } from './calculateLocationTickets.js'
import { applyTicketLog, type TicketLogEntry } from './applyTicketLog.js'
import type { DbAdapter } from './dbAdapter.js'
import type {
  CompleteTicket,
  MenuItemDB,
  PromotionDB,
  TicketMenuItemDB,
  TicketPromotionDB,
} from './types.js'

const LG = 'lg-1'
const TICKET = 'ticket-1'
const ITEM = 'menu-item-1'
const TMI = 'tmi-1'
const REWARD = 'reward-5-off'
const TICKET_PROMOTION = 'ticket-promotion-1'
const COST = 2000

const makeTicket = (points: number): CompleteTicket =>
  ({
    uuid: TICKET,
    id: 1,
    time_stamp: '2026-01-01T12:00:00.000Z',
    status: 'COMPLETE',
    location_group_uuid: LG,
    app_unique_uuid: 'app-1',
    fulfillment_uuid: 'fulfillment-1',
    fulfillment_type: 'PICKUP',
    guest_uuid: 'guest-1',
    guest_address_uuid: '',
    table_uuid: '',
    user_name: 'guest@example.com',
    first_name: 'Guest',
    last_name: 'Example',
    email: 'guest@example.com',
    phone: '',
    address: '',
    anonymous_address: '',
    points,
    payment_uuid: '',
  }) as CompleteTicket

const makeMenuItem = (whole: number): MenuItemDB => ({
  uuid: ITEM,
  cache: '',
  name: '$20 ticket item',
  description: '',
  active: true,
  price_whole: whole,
  price_hundredths: 0,
})

const makeTicketMenuItem = (): TicketMenuItemDB => ({
  uuid: TMI,
  ticket_uuid: TICKET,
  menu_item_uuid: ITEM,
  note: null,
})

const makeTicketPromotion = (): TicketPromotionDB => ({
  uuid: TICKET_PROMOTION,
  ticket_uuid: TICKET,
  promotion_uuid: REWARD,
  ticket_menu_item_uuid: null,
  time_stamp: '2026-01-01T12:00:00.000Z',
})

const makeReward = (overrides: Partial<PromotionDB> = {}): PromotionDB => ({
  uuid: REWARD,
  name: '$5 off your ticket',
  active: true,
  type: 'REWARD',
  itemless: true,
  bogo_buy: '',
  bogo_get: '',
  points_required: COST,
  points_multiplier: 0,
  promotion_is_percentage: false,
  discount_percent: 0,
  discount_whole: 5,
  discount_hundredths: 0,
  location_group_uuid: LG,
  all_week: true,
  ...overrides,
})

const run = (opts: {
  points?: number
  applied?: boolean
  reward?: Partial<PromotionDB>
  itemWhole?: number
  taxPercentage?: number
}) =>
  calculateLocationTickets({
    tickets: [makeTicket(opts.points ?? COST)],
    ticket_menu_items: [makeTicketMenuItem()],
    menu_items: [makeMenuItem(opts.itemWhole ?? 20)],
    bogo_menu_items: [],
    ticketPromotions: opts.applied ? [makeTicketPromotion()] : [],
    promotions: [makeReward(opts.reward)],
    tables: [],
    modifiers: [],
    ticketMenuItemsModifier: [],
    comboComboMenuItems: [],
    tip_percentage: 0,
    tax_percentage: opts.taxPercentage ?? 0,
  })[0]!

describe('$5 itemless reward for 2,000 points — availability', () => {
  it('is offered to an active reward when the guest has exactly 2,000 points', () => {
    const ticket = run({ points: COST })

    expect(ticket.eligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
    expect(ticket.ineligable_promotions).toHaveLength(0)
  })

  it('is not offered when the reward is inactive', () => {
    const ticket = run({ reward: { active: false } })

    expect(ticket.eligable_promotions).toHaveLength(0)
    expect(ticket.ineligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
  })

  it('is not offered when the guest has 1,999 points (one short)', () => {
    const ticket = run({ points: COST - 1 })

    expect(ticket.eligable_promotions).toHaveLength(0)
    expect(ticket.ineligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
  })

  it('is not offered when the guest has no points at all', () => {
    const ticket = run({ points: 0 })

    expect(ticket.eligable_promotions).toHaveLength(0)
    expect(ticket.ineligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
  })

  it('is not offered when the ticket total is smaller than the $5 discount', () => {
    const ticket = run({ points: COST, itemWhole: 3 })

    expect(ticket.eligable_promotions).toHaveLength(0)
    expect(ticket.ineligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
  })
})

describe('$5 itemless reward for 2,000 points — applied to a ticket', () => {
  it('takes $5.00 off the ticket and spends 2,000 points', () => {
    const ticket = run({ points: COST, applied: true })

    // $20.00 − $5.00 = $15.00
    expect(ticket.total_cents).toBe(1500)
    expect(ticket.total).toBe('15.00')
    expect(ticket.grand_total_cents).toBe(1500)

    expect(ticket.applied_promotions.map((p) => p.uuid)).toEqual([REWARD])
    expect(ticket.redeemed_points).toBe(COST)
    // 2000 − 2000 spent + 0 earned (no LOYALTY multiplier on this ticket)
    expect(ticket.end_points).toBe(0)
  })

  it('removes the reward from the available list once it is on the ticket', () => {
    const ticket = run({ points: COST, applied: true })

    expect(ticket.applied_promotions).toHaveLength(1)
    expect(ticket.eligable_promotions).toHaveLength(0)
    // The engine reports why it is no longer offerable rather than dropping it.
    expect(ticket.ineligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
  })

  it('stops offering an applied reward when the guest no longer has 2,000 points', () => {
    const ticket = run({ points: COST - 1, applied: true })

    expect(ticket.applied_promotions).toHaveLength(1)
    expect(ticket.eligable_promotions).toHaveLength(0)
    expect(ticket.ineligable_promotions.map((p) => p.uuid)).toEqual([REWARD])
  })

  it('stops offering the reward once it is inactive, even if it is still applied', () => {
    const ticket = run({ points: COST, applied: true, reward: { active: false } })

    expect(ticket.applied_promotions).toHaveLength(1)
    expect(ticket.eligable_promotions).toHaveLength(0)
  })

  it('never takes the ticket below zero when the reward is larger than the total', () => {
    const ticket = run({ points: COST, applied: true, itemWhole: 3 })

    // A $3.00 ticket can only absorb $3.00 of the $5.00 reward.
    expect(ticket.total_cents).toBe(0)
    expect(ticket.grand_total_cents).toBe(0)
    expect(ticket.applied_promotions).toHaveLength(1)
    expect(ticket.redeemed_points).toBe(COST)
  })

  it('still charges tax on the discounted total, not the original total', () => {
    const ticket = run({ points: COST, applied: true, taxPercentage: 10 })

    // $20.00 − $5.00 = $15.00, then 10% tax = $1.50
    expect(ticket.total_cents).toBe(1500)
    expect(ticket.tax_total_cents).toBe(150)
    expect(ticket.grand_total_cents).toBe(1650)
  })

  it('drops the applied reward when recovery has to rescue a negative grand total', () => {
    // The discount is floored at the subtotal, so only a negative tax/tip
    // percentage can still leave a negative grand total. The recovery pass
    // must then un-apply the itemless reward and refund its 2,000 points —
    // otherwise the ticket shows a reward the guest did not actually get.
    const ticket = run({ points: COST, applied: true, taxPercentage: -150 })

    expect(ticket.applied_promotions).toHaveLength(0)
    expect(ticket.redeemed_points).toBe(0)
    expect(ticket.total_cents).toBe(2000)
  })
})

// ─── apply / remove logs ────────────────────────────────────────────────────
//
// The two clients write these actions through the shared engine. The ticket
// row is the persisted "has reward applied" flag; APPLY_PROMOTION inserts it
// with a NULL ticket_menu_item_uuid (itemless), REMOVE_PROMOTION deletes it.

class MockAdapter implements DbAdapter {
  runs: { sql: string; params?: unknown[] }[] = []
  queryResults: Record<string, unknown[]> = {}

  onQuery(sql: string, results: unknown[]) {
    this.queryResults[sql] = results
  }

  async run(sql: string, params?: unknown[]): Promise<void> {
    this.runs.push({ sql, params })
  }

  async query(sql: string): Promise<unknown[]> {
    const key = Object.keys(this.queryResults).find((k) => sql.includes(k))
    return key ? this.queryResults[key]! : []
  }

  findRun(needle: string) {
    return this.runs.find((r) => r.sql.includes(needle))
  }
}

const logEntry = (action: TicketLogEntry['action']): TicketLogEntry => ({
  uuid: `log-${action}`,
  ticket_uuid: TICKET,
  location_group_uuid: LG,
  action,
  payload: { promotion_uuid: REWARD },
  time_stamp: 1700000000000,
})

describe('$5 itemless reward for 2,000 points — apply / remove', () => {
  it('applies the reward as an itemless ticket_promotion row (NULL menu item)', async () => {
    const adapter = new MockAdapter()
    adapter.onQuery('SELECT uuid FROM ticket', [{ uuid: TICKET }])
    adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: REWARD }])

    await applyTicketLog(adapter, logEntry('APPLY_PROMOTION'))

    const insert = adapter.findRun('INSERT OR IGNORE INTO "ticket_promotion"')
    expect(insert).toBeDefined()
    // The itemless row is identified by a NULL ticket_menu_item_uuid.
    expect(insert!.params![insert!.params!.length - 1]).toBeNull()
    expect(adapter.findRun('DELETE FROM "ticket_promotion"')).toBeUndefined()
  })

  it('removes the applied reward from the ticket', async () => {
    const adapter = new MockAdapter()
    adapter.onQuery('SELECT 1 FROM promotion', [{ uuid: REWARD }])

    await applyTicketLog(adapter, logEntry('REMOVE_PROMOTION'))

    const del = adapter.findRun('DELETE FROM "ticket_promotion"')
    expect(del).toBeDefined()
    expect(del!.params).toContain(REWARD)
  })
})
