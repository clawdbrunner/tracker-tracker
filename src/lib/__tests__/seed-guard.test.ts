// src/lib/__tests__/seed-guard.test.ts

import { describe, expect, it, vi } from "vitest"
import {
  type CachedTorrent,
  detectSeedRuleViolations,
  isSeedRuleMet,
  validateSeedRule,
} from "@/lib/seed-guard"

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}))

const RULE = { minSeedHours: 72, minRatio: 1.0, satisfiedBy: "either" as const }

const TRACKER = {
  id: 7,
  name: "Shadow",
  qbtTag: "shadow",
  seedRule: RULE as { minSeedHours?: number; minRatio?: number; satisfiedBy: "either" | "both" } | null,
}

const H1: CachedTorrent = {
  hash: "a".repeat(40),
  name: "Show.S01E01.1080p",
  state: "uploading",
  tags: "shadow, cross-seed",
  ratio: 0.2,
  seedingTime: 36000,
  completedAt: 1798000000,
}

const OTHER_HASH = "b".repeat(40)

function detect(overrides: Partial<Parameters<typeof detectSeedRuleViolations>[0]> = {}) {
  return detectSeedRuleViolations({
    previous: [H1],
    current: new Map([[H1.hash, { state: "uploading", tags: "shadow, cross-seed" }]]),
    removedHashes: [],
    isFullSync: false,
    trackers: [TRACKER],
    ...overrides,
  })
}

describe("seed rule evaluation", () => {
  it("[SG-rule] either is met by hours alone", () => {
    expect(isSeedRuleMet(RULE, 72 * 3600, 0.2)).toBe(true)
  })

  it("[SG-rule] either is met by ratio alone", () => {
    expect(isSeedRuleMet(RULE, 3600, 1.5)).toBe(true)
  })

  it("[SG-rule] either is not met when neither check passes", () => {
    expect(isSeedRuleMet(RULE, 3600, 0.2)).toBe(false)
  })

  it("[SG-rule] both needs both checks to pass", () => {
    expect(isSeedRuleMet({ ...RULE, satisfiedBy: "both" }, 72 * 3600, 0.2)).toBe(false)
    expect(isSeedRuleMet({ ...RULE, satisfiedBy: "both" }, 72 * 3600, 1.5)).toBe(true)
  })

  it("[SG-rule] a ratio-only rule uses only the ratio check", () => {
    const rule = { minRatio: 1.5, satisfiedBy: "both" as const }
    expect(isSeedRuleMet(rule, 0, 1.5)).toBe(true)
    expect(isSeedRuleMet(rule, 999999, 1.4)).toBe(false)
  })
})

describe("validateSeedRule", () => {
  it("[SG-rule] accepts a valid object", () => {
    expect(validateSeedRule({ minSeedHours: 72, minRatio: 1.0, satisfiedBy: "either" })).toBeNull()
  })

  it("[SG-rule] accepts null to clear the rule", () => {
    expect(validateSeedRule(null)).toBeNull()
  })

  it("[SG-rule] rejects satisfiedBy maybe", () => {
    expect(validateSeedRule({ satisfiedBy: "maybe", minRatio: 1 })).toMatch(/^seedRule /)
  })

  it("[SG-rule] rejects a negative minSeedHours", () => {
    expect(validateSeedRule({ satisfiedBy: "either", minSeedHours: -1 })).toMatch(/^seedRule /)
  })

  it("[SG-rule] rejects a string minRatio", () => {
    expect(validateSeedRule({ satisfiedBy: "either", minRatio: "1" })).toMatch(/^seedRule /)
  })

  it("[SG-rule] rejects an unknown key", () => {
    expect(validateSeedRule({ satisfiedBy: "either", minRatio: 1, extra: true })).toMatch(/^seedRule /)
  })

  it("[SG-rule] rejects a rule with neither criterion", () => {
    expect(validateSeedRule({ satisfiedBy: "either" })).toMatch(/^seedRule /)
  })
})

describe("detectSeedRuleViolations", () => {
  it("[SG-detect] removed via removedHashes", () => {
    const violations = detect({
      current: new Map(),
      removedHashes: [H1.hash],
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({
      trackerId: 7,
      trackerName: "Shadow",
      hash: H1.hash,
      name: "Show.S01E01.1080p",
      reason: "removed",
      seededHours: 10,
      ratio: 0.2,
      rule: RULE,
    })
  })

  it("[SG-detect] removed via full sync absence", () => {
    const violations = detect({ current: new Map(), isFullSync: true })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({
      trackerId: 7,
      reason: "removed",
      seededHours: 10,
      ratio: 0.2,
    })
  })

  it("[SG-detect] absent from a delta is not proof of removal, while a removed hash still reports", () => {
    const delta = detect({ current: new Map(), isFullSync: false, removedHashes: [] })
    expect(delta).toEqual([])
    const removed = detect({ current: new Map(), isFullSync: false, removedHashes: [H1.hash] })
    expect(removed).toHaveLength(1)
    expect(removed[0]).toMatchObject({ trackerId: 7, reason: "removed", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] stopped for pausedUP", () => {
    const violations = detect({
      current: new Map([[H1.hash, { state: "pausedUP", tags: "shadow, cross-seed" }]]),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ trackerId: 7, reason: "stopped", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] stopped for stoppedUP", () => {
    const violations = detect({
      current: new Map([[H1.hash, { state: "stoppedUP", tags: "shadow, cross-seed" }]]),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ trackerId: 7, reason: "stopped", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] stopped for error", () => {
    const violations = detect({
      current: new Map([[H1.hash, { state: "error", tags: "shadow, cross-seed" }]]),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ trackerId: 7, reason: "stopped", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] stopped for missingFiles", () => {
    const violations = detect({
      current: new Map([[H1.hash, { state: "missingFiles", tags: "shadow, cross-seed" }]]),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ trackerId: 7, reason: "stopped", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] untagged when the tracker tag is gone", () => {
    const violations = detect({
      current: new Map([[H1.hash, { state: "uploading", tags: "cross-seed" }]]),
    })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({ trackerId: 7, reason: "untagged", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] rule met by seeding time is no violation, while the unmet fixture still violates", () => {
    const met = detect({ previous: [{ ...H1, seedingTime: 300000 }] })
    expect(met).toEqual([])
    const unmet = detect({ previous: [{ ...H1, seedingTime: 3600 }], removedHashes: [H1.hash] })
    expect(unmet).toHaveLength(1)
    expect(unmet[0]).toMatchObject({ trackerId: 7, reason: "removed", seededHours: 1, ratio: 0.2 })
  })

  it("[SG-detect] not complete is no violation, while a complete torrent still violates", () => {
    expect(detect({ previous: [{ ...H1, completedAt: -1 }], removedHashes: [H1.hash] })).toEqual([])
    expect(detect({ previous: [{ ...H1, completedAt: 0 }], removedHashes: [H1.hash] })).toEqual([])
    const complete = detect({ previous: [H1], removedHashes: [H1.hash] })
    expect(complete).toHaveLength(1)
    expect(complete[0]).toMatchObject({ trackerId: 7, reason: "removed", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] no rule is no violation, while a rule-bearing tracker still violates", () => {
    const noRule = detect({
      trackers: [{ ...TRACKER, seedRule: null }],
      removedHashes: [H1.hash],
    })
    expect(noRule).toEqual([])
    const withRule = detect({ removedHashes: [H1.hash] })
    expect(withRule).toHaveLength(1)
    expect(withRule[0]).toMatchObject({ trackerId: 7, reason: "removed", seededHours: 10, ratio: 0.2 })
  })

  it("[SG-detect] an unmapped tag is no violation, while a mapped tag still violates", () => {
    const unmapped = detect({
      previous: [{ ...H1, hash: OTHER_HASH, tags: "other" }],
      current: new Map(),
      removedHashes: [OTHER_HASH],
    })
    expect(unmapped).toEqual([])
    const mapped = detect({
      previous: [{ ...H1, hash: OTHER_HASH }],
      current: new Map(),
      removedHashes: [OTHER_HASH],
    })
    expect(mapped).toHaveLength(1)
    expect(mapped[0]).toMatchObject({ trackerId: 7, reason: "removed", hash: OTHER_HASH, seededHours: 10, ratio: 0.2 })
  })
})
