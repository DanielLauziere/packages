import { calculateCombos } from "./calculateCombos.js";
import { isPromotionScheduled } from "./promotionSchedule.js";
import {
  BogoMenuItemDB,
  ComboComboMenuItemDB,
  CompleteTicket,
  MenuItemDB,
  MenuItemModifierGroupModifierDB,
  PromotionDB,
  ReturnCompleteTicket,
  ReturnMenuItem,
  ReturnPromotion,
  TableDB,
  TicketMenuItemDB,
  TicketMenuItemModifierDB,
  TicketPromotionDB,
} from "./types.js";

export type CalculateLocationTicketsInput = {
  tickets: CompleteTicket[];
  ticket_menu_items: TicketMenuItemDB[];
  menu_items: MenuItemDB[];
  bogo_menu_items: BogoMenuItemDB[];
  ticketPromotions: TicketPromotionDB[];
  promotions: PromotionDB[];
  tables: TableDB[];
  modifiers: MenuItemModifierGroupModifierDB[];
  ticketMenuItemsModifier: TicketMenuItemModifierDB[];
  comboComboMenuItems: ComboComboMenuItemDB[];
  tip_percentage: number;
  tax_percentage: number;
  /**
   * Clock used for promotion scheduling (`all_week` / day flags). Optional:
   * defaults to the device clock. Inject it in tests, and in any client whose
   * schedule must follow the server's timezone rather than the device's.
   * See omni/docs/.planz/loyalty-points-promotions-review.md item 5.
   */
  now?: Date;
};

export type LocationTicketMemo = Map<
  string,
  { signature: string; value: ReturnCompleteTicket }
>;

/**
 * Cache key for the schedule clock: minute resolution. The schedule only has
 * day granularity, but keying to the minute means a promotion that becomes
 * active at midnight is picked up without waiting for an unrelated recalc.
 */
function scheduleNowKey(now?: Date): string {
  const d = now ?? new Date();
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
}

/**
 * The one ticket display order — tablero board, floor-map sheet, and every
 * list built from calculateLocationTickets[Memoized]:
 *   table (numbers first, empty table last) → ticket id → uuid.
 *
 * Never tie-break on `time_stamp`: it is device-local — the creating device
 * stores its own clock while peers derive it from the first ticket_log they
 * apply (ensureTicketExists) — so the same ticket sorts differently on each
 * device. `id` = ticketIdFromUUID(uuid), a pure function of uuid, so it is
 * identical on every device and engine; uuid resolves the rare id collision.
 */
export function compareTicketsForDisplay(
  a: { table_name?: string; id: number; uuid: string },
  b: { table_name?: string; id: number; uuid: string },
): number {
  const aName = a.table_name || "";
  const bName = b.table_name || "";
  if (aName === "" || bName === "") {
    if (aName !== bName) return aName === "" ? 1 : -1;
  } else {
    const ai = Number(aName);
    const bi = Number(bName);
    const aIsNum = !Number.isNaN(ai);
    const bIsNum = !Number.isNaN(bi);
    const textDiff =
      aIsNum && bIsNum
        ? ai - bi
        : aIsNum
          ? -1
          : bIsNum
            ? 1
            : aName.localeCompare(bName);
    if (textDiff !== 0) return textDiff;
  }
  const idDiff = Number(a.id) - Number(b.id);
  if (idDiff !== 0) return idDiff;
  if (a.uuid < b.uuid) return -1;
  if (a.uuid > b.uuid) return 1;
  return 0;
}

export const calculateLocationTickets = ({
  tickets,
  ticket_menu_items,
  menu_items,
  bogo_menu_items,
  ticketPromotions,
  promotions,
  tables,
  modifiers,
  ticketMenuItemsModifier,
  comboComboMenuItems,
  tip_percentage,
  tax_percentage,
  now,
}: CalculateLocationTicketsInput): ReturnCompleteTicket[] => {
  const returnTickets: ReturnCompleteTicket[] = [];
  const scheduleNow = now ?? new Date();

  let multiplier = 0;
  let hasActiveLoyalty = false;
  for (const promotion of promotions) {
    if (promotion.active && promotion.type === "LOYALTY") {
      hasActiveLoyalty = true;
      if (promotion.points_multiplier > multiplier) {
        multiplier = promotion.points_multiplier;
      }
    }
  }
  // An active loyalty program means the guest EARNS at the plain per-dollar
  // rate. A row configured with `points_multiplier = 0` (the DB default; the
  // admin form's min is client-side only) used to leave the max at 0, so the
  // program showed as active while the guest earned nothing.
  // See omni/docs/.planz/loyalty-points-promotions-review.md item 9.
  if (hasActiveLoyalty && multiplier === 0) multiplier = 1;

  for (const currentTicket of tickets) {
    let total_cents = 0;

    const ticket: ReturnCompleteTicket = {
      uuid: currentTicket.uuid,
      id: currentTicket.id,
      time_stamp: currentTicket.time_stamp,
      status: currentTicket.status,
      location_group_uuid: currentTicket.location_group_uuid,
      app_unique_uuid: currentTicket.app_unique_uuid,
      fulfillment_uuid: currentTicket.fulfillment_uuid,
      guest_uuid: currentTicket.guest_uuid,
      guest_address_uuid: currentTicket.guest_address_uuid,
      table_uuid: currentTicket.table_uuid,
      user_name: currentTicket.user_name,
      first_name: currentTicket.first_name,
      last_name: currentTicket.last_name,
      email: currentTicket.email,
      phone: currentTicket.phone,
      fulfillment_type: currentTicket.fulfillment_type,
      address: currentTicket.address,
      anonymous_address: currentTicket.anonymous_address,
      guests_points: currentTicket.points || 0,
      payment_uuid: currentTicket.payment_uuid,
      admin_uuid: currentTicket.admin_uuid ?? null,
      print_success: currentTicket.print_success ?? null,
      print_row_count: currentTicket.print_row_count ?? null,
      print_failed: currentTicket.print_failed ?? null,
      menu_items: [],
      combos: [],
      applied_promotions: [],
      eligable_promotions: [],
      ineligable_promotions: [],
      redeemed_points: 0,
      total_points: 0,
      end_points: 0,
      total_cents: 0,
      total: "0.00",
      tip_total: "0.00",
      tax_total: "0.00",
      tax_total_cents: 0,
      grand_total: "0.00",
      grand_total_cents: 0,
    };

    if (currentTicket.table_uuid) {
      const table = tables.find((t) => t.uuid === currentTicket.table_uuid);
      if (table) ticket.table_name = table.name;
    }

    const ticketItemsForThisTicket = ticket_menu_items.filter(
      (t) => t.ticket_uuid === currentTicket.uuid,
    );

    const [remainingItems, combos, comboTotal] = calculateCombos(
      [...ticketItemsForThisTicket],
      comboComboMenuItems,
      menu_items,
    );

    ticket.combos = combos;
    total_cents += comboTotal;

    for (const tmi of remainingItems) {
      const menu_item = menu_items.find((mi) => mi.uuid === tmi.menu_item_uuid);
      if (!menu_item) continue;

      const returnMenuItem: ReturnMenuItem = {
        uuid: menu_item.uuid,
        cache: menu_item.cache,
        active: menu_item.active,
        name: menu_item.name,
        description: menu_item.description,
        price_whole: menu_item.price_whole,
        price_hundredths: menu_item.price_hundredths,
        original_price_whole: 0,
        original_price_hundredths: 0,
        ticket_menu_item_uuid: tmi.uuid,
        ticket_menu_item_note: tmi.note,
        available_modifiers: [],
        applied_modifiers: [],
        applied_promotions: [],
      };

      for (const modifier of modifiers) {
        if (modifier.menu_item_uuid !== menu_item.uuid) continue;

        returnMenuItem.available_modifiers.push(modifier);
        returnMenuItem.modifier_group_amount_required =
          modifier.amount_required;

        for (const tm of ticketMenuItemsModifier) {
          if (
            tm.modifier_uuid === modifier.uuid &&
            tm.ticket_menu_item_uuid === tmi.uuid
          ) {
            const appliedModifier = {
              ...modifier,
              ticket_menu_item_modifier_uuid: tm.uuid,
            };

            returnMenuItem.applied_modifiers.push(appliedModifier);
            total_cents +=
              modifier.price_whole * 100 + modifier.price_hundredths;
          }
        }
      }

      for (const tp of ticketPromotions) {
        if (tp.ticket_menu_item_uuid !== tmi.uuid) continue;

        // One item carries at most one promotion. The apply path replaces the
        // row on APPLY_PROMOTION, but two can survive out-of-order sync or a
        // direct write; pricing them both made `total_cents` less than the
        // item and counted every reward's points.
        // See omni/docs/.planz/loyalty-points-promotions-review.md item 8.
        if (returnMenuItem.applied_promotions.length > 0) continue;

        const promotion = promotions.find((p) => p.uuid === tp.promotion_uuid);
        if (!promotion) continue;

        const promot: ReturnPromotion = { ...promotion };

        returnMenuItem.applied_promotions.push(promot);
        ticket.applied_promotions.push(promot);

        if (promot.type === "PROMOTION" || promot.type === "REWARD") {
          const cents =
            menu_item.price_whole * 100 + menu_item.price_hundredths;
          let discount = 0;
          if (promot.promotion_is_percentage) {
            discount = Math.floor((cents * promot.discount_percent) / 100);
          } else {
            discount = promot.discount_whole * 100 + promot.discount_hundredths;
          }
          // An item-level discount can never exceed the item's own price: a
          // $1.15 fixed discount on a $0.50 item used to leave
          // `price_whole = -1, price_hundredths = 55`, so the item's line total
          // was negative and pulled the ticket below zero.
          // See omni/docs/.planz/loyalty-points-promotions-review.md item 7.
          const final = Math.max(0, cents - discount);
          returnMenuItem.price_whole = Math.floor(final / 100);
          returnMenuItem.price_hundredths = final % 100;
        }
        returnMenuItem.original_price_whole = menu_item.price_whole;
        returnMenuItem.original_price_hundredths = menu_item.price_hundredths;
      }

      total_cents +=
        returnMenuItem.price_whole * 100 + returnMenuItem.price_hundredths;
      ticket.menu_items.push(returnMenuItem);
    }

    const itemlessDiscounts: number[] = [];
    for (const tp of ticketPromotions) {
      if (tp.ticket_menu_item_uuid) continue;

      const promotion = promotions.find(
        (p) =>
          p.uuid === tp.promotion_uuid && p.type === "REWARD" && p.itemless,
      );
      if (!promotion) continue;

      const promot: ReturnPromotion = { ...promotion };
      ticket.applied_promotions.push(promot);

      let discount: number;
      if (promot.promotion_is_percentage) {
        discount = Math.floor((total_cents * promot.discount_percent) / 100);
      } else {
        discount = promot.discount_whole * 100 + promot.discount_hundredths;
      }
      // An itemless reward must never take the ticket below zero. Without this
      // floor the subtotal stays negative whenever tax/tip are zero, which then
      // drives the earned-points math and the persisted ticket price negative.
      // See omni/docs/.planz/loyalty-points-promotions-review.md item 2.
      discount = Math.min(discount, Math.max(0, total_cents));
      total_cents -= discount;
      itemlessDiscounts.push(discount);
    }

    for (const promo of ticket.applied_promotions) {
      if (promo.type === "REWARD") {
        // A reward COSTS points, so its contribution can never be negative.
        // The server normalises points_required on the way in, but a legacy or
        // hand-edited row can still hold a negative value — without this clamp
        // it would push redeemed_points below zero and GRANT points.
        // See omni/docs/.planz/loyalty-points-promotions-review.md item 12.
        ticket.redeemed_points += Math.max(0, promo.points_required ?? 0);
      }
    }

    ticket.total_points = Math.floor((total_cents * multiplier) / 100);
    ticket.end_points =
      ticket.guests_points - ticket.redeemed_points + ticket.total_points;
    ticket.total_cents = total_cents;

    // Sign-safe money formatting.
    //
    // Both engines used `c % 100` for the cents part, which keeps the sign of a
    // negative value: -5 became `-1.-5` in JS and `0.0-5` in Go. Tip and tax are
    // derived from the (clamped, non-negative) subtotal, so this only surfaces
    // with a negative location-group percentage or a legacy row — but the string
    // is sent to clients and printed, so it must be well-formed either way.
    // See omni/docs/.planz/loyalty-points-promotions-review.md item 19.
    const format = (c: number) => {
      const sign = c < 0 ? '-' : ''
      const abs = Math.abs(c)
      return `${sign}${Math.floor(abs / 100)}.${('0' + (abs % 100)).slice(-2)}`
    };
    ticket.total = format(total_cents);

    const tipCents =
      currentTicket.fulfillment_uuid === "ed345e57-4fb1-4111-8603-9c820417ed3e"
        ? Math.floor((tip_percentage * total_cents) / 100)
        : 0;
    ticket.tip_total = format(tipCents);

    const taxCents = Math.floor((tax_percentage * total_cents) / 100);
    ticket.tax_total = format(taxCents);
    ticket.tax_total_cents = taxCents;

    let grand_total = total_cents + tipCents + taxCents;
    ticket.grand_total_cents = grand_total;
    ticket.grand_total = format(grand_total);

    // If discounts push grand_total negative, remove itemless promotions one at a time until we recover
    if (grand_total < 0) {
      const removeIndexes: number[] = [];
      let discIdx = 0;
      for (let i = 0; i < ticket.applied_promotions.length; i++) {
        const p = ticket.applied_promotions[i]!;
        if (!p.itemless) continue;
        total_cents += itemlessDiscounts[discIdx];
        discIdx++;
        const recalcTip =
          ticket.fulfillment_uuid === "ed345e57-4fb1-4111-8603-9c820417ed3e"
            ? Math.floor((tip_percentage * total_cents) / 100)
            : 0;
        const recalcTax = Math.floor((tax_percentage * total_cents) / 100);
        grand_total = total_cents + recalcTip + recalcTax;
        removeIndexes.push(i);
        if (grand_total >= 0) break;
      }
      for (const idx of removeIndexes.reverse()) {
        ticket.applied_promotions.splice(idx, 1);
      }
      // Recompute redeemed_points from remaining promotions
      ticket.redeemed_points = 0;
      for (const promo of ticket.applied_promotions) {
        if (promo.type === "REWARD") {
          // Same clamp as the primary pass — a reward cannot grant points.
          ticket.redeemed_points += Math.max(0, promo.points_required ?? 0);
        }
      }
      // Recalculate
      ticket.total_points = Math.floor((total_cents * multiplier) / 100);
      ticket.end_points =
        ticket.guests_points - ticket.redeemed_points + ticket.total_points;
      ticket.total_cents = total_cents;
      ticket.total = format(total_cents);
      const newTipCents =
        ticket.fulfillment_uuid === "ed345e57-4fb1-4111-8603-9c820417ed3e"
          ? Math.floor((tip_percentage * total_cents) / 100)
          : 0;
      ticket.tip_total = format(newTipCents);
      const newTaxCents = Math.floor((tax_percentage * total_cents) / 100);
      ticket.tax_total = format(newTaxCents);
      ticket.tax_total_cents = newTaxCents;
      grand_total = total_cents + newTipCents + newTaxCents;
      ticket.grand_total_cents = grand_total;
      ticket.grand_total = format(grand_total);
    }

    for (const promotion of promotions) {
      let eligable = false;
      const promot: ReturnPromotion = { ...promotion };

      for (const bogo of bogo_menu_items) {
        if (
          bogo.bogo_uuid === promotion.bogo_buy &&
          promotion.type === "PROMOTION"
        ) {
          for (const mi of ticket.menu_items) {
            if (
              mi.uuid === bogo.menu_item_uuid &&
              (mi.applied_promotions.length === 0 ||
                mi.applied_promotions[0]!.uuid !== promot.uuid)
            ) {
              eligable = true;
              break;
            }
          }
        }

        if (
          bogo.bogo_uuid === promotion.bogo_get &&
          promotion.type === "REWARD" &&
          // An itemless reward is priced against the whole ticket, never a
          // single item. A stray bogo_get left on an itemless row must not let
          // it bypass the itemless total guard. Go already excludes it
          // (`&& !promotion.Itemless`); this keeps both engines identical.
          !promotion.itemless
        ) {
          for (const mi of ticket.menu_items) {
            if (
              mi.uuid === bogo.menu_item_uuid &&
              (mi.applied_promotions.length === 0 ||
                mi.applied_promotions[0]!.uuid !== promot.uuid) &&
              ticket.guests_points - ticket.redeemed_points >=
                promotion.points_required
            ) {
              eligable = true;
              break;
            }
          }
        }
      }

      if (promotion.type === "REWARD" && promotion.itemless) {
        // Eligibility must read the same representation the discount math
        // uses: percentage rewards store their value in `discount_percent`,
        // leaving `discount_whole/hundredths` at 0 — a fixed-only guard would
        // pass 0 <= grand_total for every ticket, offering a 100%-off reward
        // on a $0.01 ticket. See omni/docs/.planz/loyalty-points-promotions-review.md item 1.
        const discount = promot.promotion_is_percentage
          ? Math.floor((ticket.grand_total_cents * promot.discount_percent) / 100)
          : promot.discount_whole * 100 + promot.discount_hundredths;
        if (
          discount <= ticket.grand_total_cents &&
          ticket.guests_points - ticket.redeemed_points >=
            promotion.points_required
        ) {
          eligable = true;
          for (const ap of ticket.applied_promotions) {
            if (ap.uuid === promot.uuid) eligable = false;
          }
        }
      }

      if (
        eligable &&
        promotion.active &&
        isPromotionScheduled(promotion, scheduleNow)
      ) {
        ticket.eligable_promotions.push(promot);
      } else {
        ticket.ineligable_promotions.push(promot);
      }
    }

    returnTickets.push(ticket);
  }

  returnTickets.sort(compareTicketsForDisplay);

  return returnTickets;
};

/** Recalculate only tickets whose own rows or shared pricing inputs changed. */
export function calculateLocationTicketsMemoized(
  input: CalculateLocationTicketsInput,
  cache: LocationTicketMemo,
): ReturnCompleteTicket[] {
  const sharedSignature = JSON.stringify([
    input.menu_items,
    input.bogo_menu_items,
    input.promotions,
    input.tables,
    input.modifiers,
    input.comboComboMenuItems,
    input.tip_percentage,
    input.tax_percentage,
    // Scheduling reads the clock: a stale entry would keep offering yesterday's
    // day-scheduled promotion. Keyed to the minute — the finest resolution the
    // schedule has.
    scheduleNowKey(input.now),
  ]);
  const itemsByTicket = new Map<string, TicketMenuItemDB[]>();
  for (const row of input.ticket_menu_items) {
    const rows = itemsByTicket.get(row.ticket_uuid) ?? [];
    rows.push(row);
    itemsByTicket.set(row.ticket_uuid, rows);
  }
  const modifiersByTicket = new Map<string, TicketMenuItemModifierDB[]>();
  for (const row of input.ticketMenuItemsModifier) {
    const rows = modifiersByTicket.get(row.ticket_uuid) ?? [];
    rows.push(row);
    modifiersByTicket.set(row.ticket_uuid, rows);
  }
  const promotionsByTicket = new Map<string, TicketPromotionDB[]>();
  for (const row of input.ticketPromotions) {
    const rows = promotionsByTicket.get(row.ticket_uuid) ?? [];
    rows.push(row);
    promotionsByTicket.set(row.ticket_uuid, rows);
  }

  const seen = new Set<string>();
  const result: ReturnCompleteTicket[] = [];
  for (const ticket of input.tickets) {
    seen.add(ticket.uuid);
    const ticketItems = itemsByTicket.get(ticket.uuid) ?? [];
    const ticketModifiers = modifiersByTicket.get(ticket.uuid) ?? [];
    const ticketPromos = promotionsByTicket.get(ticket.uuid) ?? [];
    const signature = JSON.stringify([
      sharedSignature,
      ticket,
      ticketItems,
      ticketModifiers,
      ticketPromos,
    ]);
    const previous = cache.get(ticket.uuid);
    if (previous?.signature === signature) {
      result.push(previous.value);
      continue;
    }

    const calculated = calculateLocationTickets({
      ...input,
      tickets: [ticket],
      ticket_menu_items: ticketItems,
      ticketMenuItemsModifier: ticketModifiers,
      ticketPromotions: ticketPromos,
    })[0];
    if (calculated) {
      cache.set(ticket.uuid, { signature, value: calculated });
      result.push(calculated);
    }
  }
  for (const ticketUuid of cache.keys()) {
    if (!seen.has(ticketUuid)) cache.delete(ticketUuid);
  }
  result.sort(compareTicketsForDisplay);
  return result;
}
