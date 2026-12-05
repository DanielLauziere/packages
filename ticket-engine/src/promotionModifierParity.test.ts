import { describe, expect, it } from "vitest";
import { calculateLocationTickets } from "./calculateLocationTickets.js";
import type {
  CompleteTicket,
  MenuItemDB,
  MenuItemModifierGroupModifierDB,
  PromotionDB,
  TicketMenuItemDB,
  TicketMenuItemModifierDB,
  TicketPromotionDB,
} from "./types.js";

/**
 * Item-level promotion on a MODIFIER-priced line — the TS half of the
 * parity pair with omni's `guestPointsModel.ListLineCents`
 * (TestListLineCents_PromotionAppliesToModifiers in
 * omni/src/modals/guestPointsModel_test.go).
 *
 * Both engines must discount a line by (item price + applied modifiers), or a
 * ticket would earn points on one side of a LAN sync at a different total
 * than the other. Change both tests together.
 *
 * See omni/docs/.planz/loyalty-points-promotions-review.md item 2.
 */

const u = (n: number): string =>
  `00000000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;

const LG = u(1);

const ticket = (): CompleteTicket => ({
  uuid: u(10),
  id: 1010,
  time_stamp: "2026-01-01T12:00:00.000Z",
  status: "PAID",
  location_group_uuid: LG,
  app_unique_uuid: "",
  fulfillment_uuid: "",
  fulfillment_type: "",
  guest_uuid: "",
  guest_address_uuid: "",
  table_uuid: "",
  user_name: "",
  first_name: "",
  last_name: "",
  email: "",
  phone: "",
  address: "",
  anonymous_address: "",
  points: 0,
  payment_uuid: "",
});

const run = (
  discountWhole: number,
  modifierWhole: number,
): CompleteTicket[] => {
  const menuItem: MenuItemDB = {
    uuid: u(20),
    cache: u(120),
    name: "Burger",
    description: "",
    active: true,
    price_whole: 5,
    price_hundredths: 0,
  };
  const line: TicketMenuItemDB = {
    uuid: u(21),
    ticket_uuid: u(10),
    menu_item_uuid: u(20),
    note: null,
  };
  const mod: MenuItemModifierGroupModifierDB = {
    uuid: u(22),
    menu_item_uuid: u(20),
    name: "Extra",
    active: true,
    price_whole: modifierWhole,
    price_hundredths: 0,
    amount_required: 0,
  };
  const modLink: TicketMenuItemModifierDB = {
    uuid: u(23),
    ticket_menu_item_uuid: u(21),
    modifier_uuid: u(22),
    ticket_uuid: u(10),
  };
  const promo: PromotionDB = {
    uuid: u(30),
    name: "line-off",
    active: true,
    type: "PROMOTION",
    itemless: false,
    bogo_buy: "",
    bogo_get: "",
    points_required: 0,
    points_multiplier: 0,
    promotion_is_percentage: false,
    discount_percent: 0,
    discount_whole: discountWhole,
    discount_hundredths: 0,
    location_group_uuid: LG,
    all_week: true,
  };
  const applied: TicketPromotionDB = {
    uuid: u(31),
    ticket_uuid: u(10),
    promotion_uuid: u(30),
    ticket_menu_item_uuid: u(21),
    time_stamp: "2026-01-01T12:00:00.000Z",
  };

  return calculateLocationTickets({
    tickets: [ticket()],
    ticket_menu_items: [line],
    menu_items: [menuItem],
    bogo_menu_items: [],
    ticketPromotions: [applied],
    promotions: [promo],
    tables: [],
    modifiers: [mod],
    ticketMenuItemsModifier: [modLink],
    comboComboMenuItems: [],
    tip_percentage: 0,
    tax_percentage: 0,
  });
};

describe("item-level promotion on a modifier-priced line (parity with Go ListLineCents)", () => {
  it("discounts the item PLUS its modifiers: ($5 + $3) - $2 = $6", () => {
    const [t] = run(2, 3);
    expect(t.total_cents).toBe(600);
  });

  it("floors the ITEM at 0 when the discount exceeds it, modifiers stay charged: max(0, $5 - $10) + $3 = $3", () => {
    const [t] = run(10, 3);
    expect(t.total_cents).toBe(300);
  });
});
