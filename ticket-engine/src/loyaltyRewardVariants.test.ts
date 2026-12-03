/**
 * Loyalty reward variants — item-bound, zero-point, percentage/amount and
 * day-of-week schedules.
 *
 * This suite complements loyaltyItemlessReward.test.ts. That file pins one
 * concrete itemless reward end-to-end; this one pins the *shapes* a promotion
 * can take and the happy/sad path of each:
 *
 *   item-bound vs itemless        (one menu item, several menu items)
 *   points_required = 0 vs > 0
 *   promotion_is_percentage        (percentage vs fixed amount)
 *   all_week / mon..sun            (daily availability)
 *
 * The engine is the shared source of truth, so every assertion here is the
 * contract both clients and the Go port must match.
 */

import { describe, it, expect } from 'vitest'
import { calculateLocationTickets } from './calculateLocationTickets.js'
import type {
  BogoMenuItemDB,
  CompleteTicket,
  MenuItemDB,
  PromotionDB,
  TicketMenuItemDB,
  TicketPromotionDB,
} from './types.js'

const LG = 'lg-1'
const TICKET = 'ticket-1'
const ITEM_A = 'item-a'
const ITEM_B = 'item-b'
const ITEM_C = 'item-c'
const TMI_A = `tmi-${ITEM_A}`
const TMI_B = `tmi-${ITEM_B}`
const TMI_C = `tmi-${ITEM_C}`
const BOGO = 'bogo-group-1'
const REWARD = 'reward-1'

const MONDAY = new Date(2026, 0, 5, 12, 0, 0)
const TUESDAY = new Date(2026, 0, 6, 12, 0, 0)
const WEDNESDAY = new Date(2026, 0, 7, 12, 0, 0)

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

const makeMenuItem = (uuid: string, whole: number): MenuItemDB => ({
  uuid,
  cache: `cache-${uuid}`,
  name: `Item ${uuid}`,
  description: '',
  active: true,
  price_whole: whole,
  price_hundredths: 0,
})

const makeTMI = (uuid: string, menuItemUuid: string): TicketMenuItemDB => ({
  uuid,
  ticket_uuid: TICKET,
  menu_item_uuid: menuItemUuid,
  note: null,
})

const makeBogo = (bogoUuid: string, menuItemUuid: string): BogoMenuItemDB => ({
  uuid: `bogo-${menuItemUuid}`,
  bogo_uuid: bogoUuid,
  menu_item_uuid: menuItemUuid,
})

const makeTP = (
  uuid: string,
  promotionUuid: string,
  ticketMenuItemUuid: string | null,
): TicketPromotionDB => ({
  uuid,
  ticket_uuid: TICKET,
  promotion_uuid: promotionUuid,
  ticket_menu_item_uuid: ticketMenuItemUuid,
  time_stamp: '2026-01-01T12:00:00.000Z',
})

const makeReward = (overrides: Partial<PromotionDB> = {}): PromotionDB => ({
  uuid: REWARD,
  name: 'Reward',
  active: true,
  type: 'REWARD',
  itemless: false,
  bogo_buy: '',
  bogo_get: BOGO,
  points_required: 10,
  points_multiplier: 0,
  promotion_is_percentage: false,
  discount_percent: 0,
  discount_whole: 5,
  discount_hundredths: 0,
  location_group_uuid: LG,
  all_week: true,
  ...overrides,
})

type RunOptions = {
  points?: number
  items?: MenuItemDB[]
  ticketMenuItems?: TicketMenuItemDB[]
  bogo?: BogoMenuItemDB[]
  applied?: TicketPromotionDB[]
  reward?: Partial<PromotionDB>
  now?: Date
}

const run = (opts: RunOptions = {}) => {
  const items = opts.items ?? [makeMenuItem(ITEM_A, 20)]
  const ticketMenuItems =
    opts.ticketMenuItems ??
    items.map((item) => makeTMI(`tmi-${item.uuid}`, item.uuid))

  return calculateLocationTickets({
    tickets: [makeTicket(opts.points ?? 100)],
    ticket_menu_items: ticketMenuItems,
    menu_items: items,
    bogo_menu_items: opts.bogo ?? [makeBogo(BOGO, ITEM_A)],
    ticketPromotions: opts.applied ?? [],
    promotions: [makeReward(opts.reward)],
    tables: [],
    modifiers: [],
    ticketMenuItemsModifier: [],
    comboComboMenuItems: [],
    tip_percentage: 0,
    tax_percentage: 0,
    now: opts.now ?? MONDAY,
  })[0]!
}

const eligibleUuids = (t: ReturnType<typeof run>) =>
  t.eligable_promotions.map((p) => p.uuid)
const ineligibleUuids = (t: ReturnType<typeof run>) =>
  t.ineligable_promotions.map((p) => p.uuid)

// ─── Item-bound reward: one menu item ──────────────────────────────────────

describe('item-bound reward — one menu item', () => {
  it('is offered when the linked menu item is on the ticket', () => {
    const t = run()
    expect(eligibleUuids(t)).toEqual([REWARD])
    expect(t.ineligable_promotions).toHaveLength(0)
  })

  it('is not offered when the linked menu item is not on the ticket', () => {
    const t = run({
      items: [makeMenuItem(ITEM_B, 10)],
      bogo: [makeBogo(BOGO, ITEM_A)],
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('is not offered when the guest cannot afford it', () => {
    const t = run({ points: 9, reward: { points_required: 10 } })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('is offered when points_required is 0 even if the guest has no points', () => {
    const t = run({ points: 0, reward: { points_required: 0 } })
    expect(eligibleUuids(t)).toEqual([REWARD])
  })

  it('is not offered when it is inactive', () => {
    const t = run({ reward: { active: false } })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('is not offered a second time on the same item', () => {
    const t = run({ applied: [makeTP('tp-1', REWARD, TMI_A)] })
    expect(t.applied_promotions).toHaveLength(1)
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('takes a fixed $5.00 off the linked item and spends its points', () => {
    const t = run({
      points: 100,
      reward: { points_required: 10, discount_whole: 5 },
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    // $20.00 item − $5.00 = $15.00
    expect(t.menu_items[0]!.price_whole).toBe(15)
    expect(t.menu_items[0]!.original_price_whole).toBe(20)
    expect(t.total_cents).toBe(1500)
    expect(t.redeemed_points).toBe(10)
    expect(t.end_points).toBe(90)
  })
})

// ─── Item-bound reward: several menu items ─────────────────────────────────

describe('item-bound reward — several linked menu items', () => {
  const twoItems = [makeMenuItem(ITEM_A, 20), makeMenuItem(ITEM_B, 10)]
  const twoBogo = [makeBogo(BOGO, ITEM_A), makeBogo(BOGO, ITEM_B)]

  it('is offered when any linked item is on the ticket', () => {
    const t = run({
      items: twoItems,
      bogo: twoBogo,
      ticketMenuItems: [makeTMI(TMI_B, ITEM_B)],
    })
    expect(eligibleUuids(t)).toEqual([REWARD])
  })

  it('is not offered when none of the linked items are on the ticket', () => {
    const t = run({
      items: [makeMenuItem(ITEM_C, 8)],
      bogo: twoBogo,
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('discounts only the item the reward is bound to', () => {
    const t = run({
      items: twoItems,
      bogo: twoBogo,
      applied: [makeTP('tp-1', REWARD, TMI_B)],
    })
    // A stays $20.00; B becomes $10.00 − $5.00 = $5.00.
    expect(t.menu_items.find((m) => m.uuid === ITEM_A)!.price_whole).toBe(20)
    expect(t.menu_items.find((m) => m.uuid === ITEM_B)!.price_whole).toBe(5)
    expect(t.total_cents).toBe(2500)
    expect(t.redeemed_points).toBe(10)
  })

  it('stays offered while another linked item is still free', () => {
    // A carries the reward; B does not, so the reward can still be applied
    // to B. One item carries at most one promotion, not one per ticket.
    const t = run({
      items: twoItems,
      bogo: twoBogo,
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    expect(t.applied_promotions).toHaveLength(1)
    expect(eligibleUuids(t)).toEqual([REWARD])
  })
})

// ─── Zero points required ──────────────────────────────────────────────────

describe('points_required = 0', () => {
  it('item-bound reward is free to redeem and spends no points', () => {
    const t = run({
      points: 0,
      reward: { points_required: 0, discount_whole: 5 },
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    expect(t.total_cents).toBe(1500)
    expect(t.redeemed_points).toBe(0)
    expect(t.end_points).toBe(0)
  })

  it('itemless reward is free to redeem and spends no points', () => {
    const t = run({
      points: 0,
      reward: {
        points_required: 0,
        itemless: true,
        bogo_get: '',
        discount_whole: 5,
      },
      applied: [makeTP('tp-1', REWARD, null)],
    })
    expect(t.total_cents).toBe(1500)
    expect(t.redeemed_points).toBe(0)
    expect(t.end_points).toBe(0)
  })

  it('a 0-point item-bound reward still needs its item on the ticket', () => {
    const t = run({
      points: 0,
      items: [makeMenuItem(ITEM_B, 10)],
      bogo: [makeBogo(BOGO, ITEM_A)],
      reward: { points_required: 0 },
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('a 0-point itemless reward still needs the ticket total to cover it', () => {
    const t = run({
      points: 0,
      items: [makeMenuItem(ITEM_A, 3)],
      reward: {
        points_required: 0,
        itemless: true,
        bogo_get: '',
        discount_whole: 5,
      },
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('a stray bogo link does not let an itemless reward bypass its total guard', () => {
    // Parity with Go (`&& !promotion.Itemless`): itemless pricing is the whole
    // ticket, so a leftover bogo_get must not turn it into an item-bound one.
    const t = run({
      points: 0,
      items: [makeMenuItem(ITEM_A, 3)],
      reward: {
        points_required: 0,
        itemless: true,
        bogo_get: BOGO,
        discount_whole: 5,
      },
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })
})

// ─── Percentage vs fixed amount ────────────────────────────────────────────

describe('percentage vs fixed amount', () => {
  it('item-bound percentage reward takes its percentage of the item price', () => {
    const t = run({
      points: 100,
      reward: {
        points_required: 10,
        promotion_is_percentage: true,
        discount_percent: 25,
        discount_whole: 0,
      },
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    // 25% of $20.00 = $5.00 off
    expect(t.menu_items[0]!.price_whole).toBe(15)
    expect(t.total_cents).toBe(1500)
    expect(t.redeemed_points).toBe(10)
  })

  it('item-bound fixed reward takes its fixed amount off the item price', () => {
    const t = run({
      points: 100,
      reward: {
        points_required: 10,
        promotion_is_percentage: false,
        discount_whole: 5,
      },
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    expect(t.menu_items[0]!.price_whole).toBe(15)
    expect(t.total_cents).toBe(1500)
  })

  it('itemless percentage reward takes its percentage of the ticket total', () => {
    const t = run({
      points: 100,
      reward: {
        points_required: 10,
        itemless: true,
        bogo_get: '',
        promotion_is_percentage: true,
        discount_percent: 10,
        discount_whole: 0,
      },
      applied: [makeTP('tp-1', REWARD, null)],
    })
    // 10% of $20.00 = $2.00 off
    expect(t.total_cents).toBe(1800)
    expect(t.redeemed_points).toBe(10)
  })

  it('itemless fixed reward takes its fixed amount off the ticket total', () => {
    const t = run({
      points: 100,
      reward: {
        points_required: 10,
        itemless: true,
        bogo_get: '',
        promotion_is_percentage: false,
        discount_whole: 5,
      },
      applied: [makeTP('tp-1', REWARD, null)],
    })
    expect(t.total_cents).toBe(1500)
  })

  it('an item-bound percentage reward needs its item on the ticket', () => {
    const t = run({
      items: [makeMenuItem(ITEM_B, 10)],
      bogo: [makeBogo(BOGO, ITEM_A)],
      reward: { promotion_is_percentage: true, discount_percent: 25 },
    })
    expect(eligibleUuids(t)).toEqual([])
  })

  it('an item-bound percentage over 100 cannot take the item negative', () => {
    const t = run({
      reward: {
        promotion_is_percentage: true,
        discount_percent: 150,
        discount_whole: 0,
      },
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    expect(t.menu_items[0]!.price_whole).toBe(0)
    expect(t.total_cents).toBe(0)
  })

  it('an itemless percentage over 100 cannot take the ticket negative', () => {
    const t = run({
      reward: {
        itemless: true,
        bogo_get: '',
        promotion_is_percentage: true,
        discount_percent: 150,
        discount_whole: 0,
      },
      applied: [makeTP('tp-1', REWARD, null)],
    })
    expect(t.total_cents).toBe(0)
    expect(t.grand_total_cents).toBe(0)
  })
})

// ─── Daily availability ────────────────────────────────────────────────────

describe('daily availability', () => {
  const mondayOnly = (overrides: Partial<PromotionDB> = {}) => ({
    all_week: false,
    mon: true,
    tue: false,
    wed: false,
    thu: false,
    fri: false,
    sat: false,
    sun: false,
    ...overrides,
  })

  it('item-bound reward is offered on its day', () => {
    const t = run({ now: MONDAY, reward: mondayOnly() })
    expect(eligibleUuids(t)).toEqual([REWARD])
  })

  it('item-bound reward is not offered on another day', () => {
    const t = run({ now: WEDNESDAY, reward: mondayOnly() })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('itemless reward is offered on its day', () => {
    const t = run({
      now: MONDAY,
      reward: { ...mondayOnly(), itemless: true, bogo_get: '' },
    })
    expect(eligibleUuids(t)).toEqual([REWARD])
  })

  it('itemless reward is not offered on another day', () => {
    const t = run({
      now: WEDNESDAY,
      reward: { ...mondayOnly(), itemless: true, bogo_get: '' },
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('a Tuesday-only reward is offered on Tuesday and not on Monday', () => {
    const tuesdayOnly = mondayOnly({ mon: false, tue: true })
    expect(eligibleUuids(run({ now: TUESDAY, reward: tuesdayOnly }))).toEqual([
      REWARD,
    ])
    expect(eligibleUuids(run({ now: MONDAY, reward: tuesdayOnly }))).toEqual([])
  })

  it('all_week ignores the day flags', () => {
    const t = run({
      now: WEDNESDAY,
      reward: mondayOnly({ all_week: true, mon: false }),
    })
    expect(eligibleUuids(t)).toEqual([REWARD])
  })

  it('all_week false with no day flag is never offered', () => {
    const t = run({
      now: MONDAY,
      reward: mondayOnly({ mon: false }),
    })
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })

  it('a percentage reward is gated by the same schedule', () => {
    const percentageMonday = mondayOnly({
      promotion_is_percentage: true,
      discount_percent: 25,
    })
    expect(eligibleUuids(run({ now: MONDAY, reward: percentageMonday }))).toEqual(
      [REWARD],
    )
    expect(
      eligibleUuids(run({ now: WEDNESDAY, reward: percentageMonday })),
    ).toEqual([])
  })

  it('a reward applied on its day is not re-offered off-schedule', () => {
    const t = run({
      now: WEDNESDAY,
      reward: mondayOnly(),
      applied: [makeTP('tp-1', REWARD, TMI_A)],
    })
    expect(t.applied_promotions).toHaveLength(1)
    expect(eligibleUuids(t)).toEqual([])
    expect(ineligibleUuids(t)).toEqual([REWARD])
  })
})
