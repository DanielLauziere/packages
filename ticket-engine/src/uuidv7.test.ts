import { describe, it, expect } from 'vitest'
import { newUuidV7, uuidTimeLead, isUuidV7 } from './uuidv7.js'

const MS = 1765300000000 // arbitrary fixed instant (2025-12-09-ish)

describe('newUuidV7', () => {
  it('emits canonical lowercase uuidv7 format', () => {
    const u = newUuidV7(MS)
    expect(u).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(isUuidV7(u)).toBe(true)
    expect(u).toBe(u.toLowerCase())
  })

  it('embeds the GIVEN stamp — not Date.now()', () => {
    // The invariant that makes cross-engine string order == mint order:
    // lead12(uuid) === time_stamp.toString(16), for any stamp.
    for (const stamp of [0, 1, MS, MS + 999, 0xffffffffffff]) {
      const u = newUuidV7(stamp)
      expect(uuidTimeLead(u)).toBe(stamp.toString(16).padStart(12, '0'))
    }
  })

  it('orders lexicographically with the stamp (uuid order == mint order)', () => {
    const stamps = [MS, MS + 1, MS + 50, MS + 1000, MS + 86_400_000]
    const uuids = stamps.map(newUuidV7)
    // Strictly increasing stamps → strictly increasing uuids under plain
    // string comparison (SQLite BINARY, JS <, Go string — all agree).
    for (let i = 1; i < uuids.length; i++) {
      expect(uuids[i]! > uuids[i - 1]!).toBe(true)
    }
  })

  it('never collides within one millisecond (random tail)', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 5000; i++) seen.add(newUuidV7(MS))
    expect(seen.size).toBe(5000)
  })

  it('rejects stamps outside the 48-bit range', () => {
    expect(() => newUuidV7(-1)).toThrow(RangeError)
    expect(() => newUuidV7(0x1000000000000)).toThrow(RangeError)
    expect(() => newUuidV7(Number.NaN)).toThrow(RangeError)
  })
})

describe('uuidTimeLead', () => {
  it('returns the 12-hex time lead', () => {
    const u = newUuidV7(MS)
    expect(uuidTimeLead(u)).toHaveLength(12)
    expect(u.startsWith(uuidTimeLead(u).slice(0, 8))).toBe(true)
  })

  it('returns empty string for non-v7 input', () => {
    expect(uuidTimeLead('not-a-uuid')).toBe('')
    // v4-shaped: version nibble wrong
    expect(
      uuidTimeLead('12345678-1234-4234-8234-123456789012'),
    ).toBe('')
  })
})
