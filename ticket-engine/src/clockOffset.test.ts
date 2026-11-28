import { describe, expect, it } from 'vitest'

import {
  clockOffsetFromServerTimestamp,
  parseServerTimestampOffset,
  SERVER_TIMESTAMP_OFFSET_LIMIT_MS,
} from './consts.js'

describe('server timestamp clock offset', () => {
  const now = 1_700_000_000_000

  it('accepts offsets within the 30-minute bound, including its boundary', () => {
    expect(clockOffsetFromServerTimestamp(now + 12_000, now)).toBe(12_000)
    expect(
      clockOffsetFromServerTimestamp(now + SERVER_TIMESTAMP_OFFSET_LIMIT_MS, now),
    ).toBe(SERVER_TIMESTAMP_OFFSET_LIMIT_MS)
    expect(
      clockOffsetFromServerTimestamp(now - SERVER_TIMESTAMP_OFFSET_LIMIT_MS, now),
    ).toBe(-SERVER_TIMESTAMP_OFFSET_LIMIT_MS)
  })

  it('rejects missing, non-finite, and over-bound server timestamps', () => {
    expect(clockOffsetFromServerTimestamp(null, now)).toBeNull()
    expect(clockOffsetFromServerTimestamp('bad', now)).toBeNull()
    expect(clockOffsetFromServerTimestamp(true, now)).toBeNull()
    expect(clockOffsetFromServerTimestamp(Number.POSITIVE_INFINITY, now)).toBeNull()
    expect(
      clockOffsetFromServerTimestamp(now + SERVER_TIMESTAMP_OFFSET_LIMIT_MS + 1, now),
    ).toBeNull()
    expect(
      clockOffsetFromServerTimestamp(now - SERVER_TIMESTAMP_OFFSET_LIMIT_MS - 1, now),
    ).toBeNull()
  })

  it('rejects unsafe persisted offsets instead of normalizing them into a usable value', () => {
    expect(parseServerTimestampOffset('1500')).toBe(1500)
    expect(parseServerTimestampOffset(null)).toBeNull()
    expect(parseServerTimestampOffset('NaN')).toBeNull()
    expect(parseServerTimestampOffset('   ')).toBeNull()
    expect(parseServerTimestampOffset(true)).toBeNull()
    expect(parseServerTimestampOffset(SERVER_TIMESTAMP_OFFSET_LIMIT_MS + 1)).toBeNull()
    expect(parseServerTimestampOffset(-SERVER_TIMESTAMP_OFFSET_LIMIT_MS - 1)).toBeNull()
  })
})
