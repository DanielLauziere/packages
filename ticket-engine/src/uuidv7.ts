/**
 * uuidv7 generator for ticket-log rows (core-logic-ticket-logs.md Model).
 *
 * The compact wire drops per-row `time_stamp`, so the uuid is the only
 * per-row ordering signal that survives delivery — the LWW guard's final
 * tie-break (`tl.uuid > ?`, byte-wise in SQLite / `<` in JS / string in Go)
 * falls back to it whenever a delivery pass flattens two same-family writes
 * onto equal stamps. A random (v4) uuid made that coin flip divergent across
 * devices; embedding the minted time in the uuid's leading bytes makes
 * uuid order == mint order, so every device folds to the same — the later —
 * write.
 *
 * Layout (RFC 9562 §5.7), canonical lowercase:
 *
 *   | 48-bit unix_ts_ms (big-endian) | '7' | 12 random bits | '10' | 62 random bits |
 *
 * INVARIANT: `lead12(uuid) === time_stamp.toString(16).padStart(12, '0')` —
 * the uuid must embed the SAME value written to the row's `time_stamp`
 * (offset-windowed in `appendLog`, `entry.TimeStamp` in Go), never a raw
 * `Date.now()`. Otherwise the author's time-order and a receiver's uuid-order
 * can disagree — a new divergence. The Go twin is
 * `domain.NewTicketLogUUID` (omni/src/domain/ticket_log_uuid.go); the two
 * must stay byte-layout-identical.
 *
 * The 74 random tail bits are load-bearing: two same-ms mints must not
 * collide (an identical uuid would silently drop a log via
 * `ON CONFLICT(uuid) DO NOTHING` and trip the server's
 * `ErrTicketLogUUIDVerificationFailed`, aborting the whole exchange).
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Cryptographically-strong bytes, with a Math.random fallback so jest /
 *  old-Node never throw (RN loads `react-native-get-random-values` first;
 *  web and Node ≥19 ship `crypto.getRandomValues` globally). */
function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const c: Crypto | undefined = globalThis.crypto;
  if (c?.getRandomValues) {
    c.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

function hexByte(b: number): string {
  return b.toString(16).padStart(2, '0');
}

/** A uuidv7 whose 48-bit lead embeds `timeStampMs` (the row's minted
 *  `time_stamp`). Canonical lowercase; `uuidv7Regex` matches its output. */
export function newUuidV7(timeStampMs: number): string {
  const ms = Math.floor(timeStampMs);
  if (!Number.isFinite(ms) || ms < 0 || ms >= 0x1000000000000) {
    throw new RangeError(
      `newUuidV7: time_stamp out of uuidv7 range: ${timeStampMs}`,
    );
  }
  // 48-bit big-endian lead — byte order (not hex-char order) is what makes
  // string comparison chronological; 12 lowercase hex chars, no hyphens.
  const lead = ms.toString(16).padStart(12, '0');
  const r = randomBytes(10)
  // group3: '7' version + 12 rand_a bits (r0 + high nibble of r1)
  // group4: variant '10' + 14 bits (low 2 bits of r1, r2, high nibble of r3)
  // group5: 62 bits → 12 hex chars (r4..r9)
  const g3 = '7' + hexByte(r[0]!) + (r[1]! >> 4).toString(16)
  const g4 =
    ((r[1]! & 0x03) | 0x08).toString(16) + hexByte(r[2]!) + (r[3]! >> 4).toString(16)
  const g5 =
    hexByte(r[4]!) +
    hexByte(r[5]!) +
    hexByte(r[6]!) +
    hexByte(r[7]!) +
    hexByte(r[8]!) +
    hexByte(r[9]!)
  return `${lead.slice(0, 8)}-${lead.slice(8, 12)}-${g3}-${g4}-${g5}`
}

/** The 12-hex-char time lead of a uuidv7 (empty string if malformed). */
export function uuidTimeLead(uuid: string): string {
  return UUID_RE.test(uuid) ? uuid.slice(0, 8) + uuid.slice(9, 13) : '';
}

export function isUuidV7(uuid: string): boolean {
  return UUID_RE.test(uuid);
}
