// src/components/charts/lib/__tests__/buffer-null.test.ts

import { describe, expect, it } from "vitest"
import { computeCandlestickData } from "@/components/charts/BufferCandlestickChart"
import { computeBufferVelocity } from "@/components/charts/BufferVelocityChart"
import { getValue } from "@/components/charts/ComparisonChart"
import { METRIC_CONFIGS } from "@/components/charts/MetricChart"
import { localDateStr } from "@/lib/formatters"
import type { Snapshot } from "@/types/api"

// ---------------------------------------------------------------------------
// Shared helper
// ---------------------------------------------------------------------------

function makeSnap(polledAt: string, overrides?: Partial<Snapshot>): Snapshot {
  return {
    polledAt,
    uploadedBytes: "0",
    downloadedBytes: "0",
    ratio: null,
    bufferBytes: "0",
    seedbonus: null,
    seedingCount: null,
    leechingCount: null,
    hitAndRuns: null,
    requiredRatio: null,
    warned: false,
    freeleechTokens: null,
    username: null,
    shareScore: null,
    group: null,
    isManual: false,
    ...overrides,
  }
}

// One GiB in bytes — makes byte counts readable in tests.
const GiB = 1073741824

// ---------------------------------------------------------------------------
// computeCandlestickData
// ---------------------------------------------------------------------------

describe("computeCandlestickData with null buffer", () => {
  it("[B2-charts-null] skips null buffer points and empty days instead of plotting 0", () => {
    const snaps = [
      makeSnap("2026-01-01T06:00:00Z", { bufferBytes: String(1 * GiB) }),
      makeSnap("2026-01-01T12:00:00Z", { bufferBytes: null }),
      makeSnap("2026-01-01T18:00:00Z", { bufferBytes: String(3 * GiB) }),
      makeSnap("2026-01-02T12:00:00Z", { bufferBytes: null }),
      makeSnap("2026-01-03T12:00:00Z", { bufferBytes: String(2 * GiB) }),
    ]

    let result: ReturnType<typeof computeCandlestickData> | undefined
    expect(() => {
      result = computeCandlestickData(snaps, 1)
    }).not.toThrow()
    if (!result) throw new Error("computeCandlestickData did not return")

    expect(result.days).toEqual(["2026-01-01", "2026-01-03"])
    expect(result.ohlc).toEqual([
      [1, 3, 1, 3],
      [2, 2, 2, 2],
    ])
    for (const candle of result.ohlc) {
      for (const value of candle) {
        expect(Number.isNaN(value)).toBe(false)
        expect(value).not.toBe(0)
      }
    }
  })
})

// ---------------------------------------------------------------------------
// computeBufferVelocity
// ---------------------------------------------------------------------------

describe("computeBufferVelocity with null buffer", () => {
  it("[B2-charts-null] skips null-buffer day pairs instead of computing fake deltas", () => {
    const snaps = [
      makeSnap("2026-01-01T12:00:00Z", { bufferBytes: String(1 * GiB) }),
      makeSnap("2026-01-02T12:00:00Z", { bufferBytes: null }),
      makeSnap("2026-01-03T12:00:00Z", { bufferBytes: String(4 * GiB) }),
      makeSnap("2026-01-04T12:00:00Z", { bufferBytes: String(6 * GiB) }),
    ]

    let result: ReturnType<typeof computeBufferVelocity> | undefined
    expect(() => {
      result = computeBufferVelocity(snaps)
    }).not.toThrow()
    if (!result) throw new Error("computeBufferVelocity did not return")

    expect(result.days).toHaveLength(1)
    expect(result.velocities).toHaveLength(1)
    expect(result.days[0]).toBe(localDateStr(new Date("2026-01-04T12:00:00Z")))
    expect(result.velocities[0]).toBe(2)
    for (const v of result.velocities) {
      expect(v).not.toBeNull()
      if (v !== null) {
        expect(Number.isNaN(v)).toBe(false)
        expect(v).not.toBe(0)
      }
    }
  })
})

// ---------------------------------------------------------------------------
// getValue
// ---------------------------------------------------------------------------

describe("getValue with null buffer", () => {
  it("[B2-charts-null] returns null for null buffer and leaves uploaded unchanged", () => {
    const nullSnap = makeSnap("2026-01-01T12:00:00Z", {
      bufferBytes: null,
      uploadedBytes: String(5 * GiB),
    })
    expect(getValue(nullSnap, "buffer")).toBeNull()
    expect(getValue(nullSnap, "uploaded")).toBe(5)

    const twoGiBSnap = makeSnap("2026-01-01T12:00:00Z", { bufferBytes: String(2 * GiB) })
    expect(getValue(twoGiBSnap, "buffer")).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// METRIC_CONFIGS buffer entry
// ---------------------------------------------------------------------------

describe("METRIC_CONFIGS buffer with null buffer", () => {
  it("[B2-charts-null] buffer metric getValue returns null for null buffer and GiB otherwise", () => {
    const nullSnap = makeSnap("2026-01-01T12:00:00Z", { bufferBytes: null })
    expect(METRIC_CONFIGS.buffer.getValue(nullSnap)).toBeNull()

    const twoGiBSnap = makeSnap("2026-01-01T12:00:00Z", { bufferBytes: String(2 * GiB) })
    expect(METRIC_CONFIGS.buffer.getValue(twoGiBSnap)).toBe(2)
  })
})
