// src/lib/__tests__/prewarn-monitor.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encrypt } from "@/lib/crypto"

const KEY = Buffer.from("abcd1234".repeat(8), "hex")
const USERNAME = "fixture_user"
const PASSWORD = "Fixture-Pass-7f3a"
const T0 = Date.UTC(2026, 11, 24, 12, 0, 0)

const fake = vi.hoisted(() => {
  const state = {
    prewarns: [] as Array<{ trackerId: number; torrentId: number; name: string }>,
  }
  const trackerPrewarns = {
    trackerId: "trackerId",
    torrentId: "torrentId",
    name: "name",
    firstSeenAt: "firstSeenAt",
  }
  const trackers = { id: "id", isActive: "isActive", encryptedLoginCredentials: "encryptedLoginCredentials" }
  const db = {
    insert: vi.fn(() => ({
      values: vi.fn((rows: Array<{ trackerId: number; torrentId: number; name: string }>) => ({
        onConflictDoNothing: vi.fn(() => ({
          returning: vi.fn(async () => {
            const inserted: Array<{ torrentId: number; name: string }> = []
            for (const row of rows) {
              const dup = state.prewarns.some(
                (p) => p.trackerId === row.trackerId && p.torrentId === row.torrentId
              )
              if (!dup) {
                state.prewarns.push({ trackerId: row.trackerId, torrentId: row.torrentId, name: row.name })
                inserted.push({ torrentId: row.torrentId, name: row.name })
              }
            }
            return inserted
          }),
        })),
      })),
    })),
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async () => []),
      })),
    })),
    update: vi.fn(),
    delete: vi.fn(),
  }
  return { state, db, trackerPrewarns, trackers }
})

vi.mock("@/lib/db", () => ({ db: fake.db }))
vi.mock("@/lib/db/schema", () => ({
  trackerPrewarns: fake.trackerPrewarns,
  trackers: fake.trackers,
  notificationTargets: { id: "id", enabled: "enabled" },
  trackerLoginState: { trackerId: "trackerId", lastLoginAt: "lastLoginAt" },
}))
vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

type SessionMod = typeof import("@/lib/prewarn/unit3d-session")
type DispatchMod = typeof import("@/lib/notifications/dispatch")

function mockSession(htmlFor: () => string) {
  return async (importOriginal: () => Promise<SessionMod>) => {
    const actual = await importOriginal()
    return {
      ...actual,
      fetchPrewarnPage: vi.fn(async () => htmlFor()),
    }
  }
}

function mockDispatch(importOriginal: () => Promise<DispatchMod>) {
  return importOriginal().then((actual) => ({
    ...actual,
    dispatchPrewarnAlert: vi.fn(async () => {}),
  }))
}

function rowHtml(id: number, name: string, datetime: string) {
  return `
    <tr x-data="userHistory" data-history-id="${id}">
      <td><a class="user-torrents__name" href="https://shadow.example.test/torrents/${id}">${name}</a></td>
      <td class="user-torrents__prewarned-at"><time datetime="${datetime}" title="${datetime}">${datetime ? datetime.slice(0, 10) : "N/A"}</time></td>
    </tr>`
}

const PAGE_A = `<table><tbody>
  ${rowHtml(6115, "South.Park.S01.1080p &amp; Extras", "2026-12-20 10:00:00")}
  ${rowHtml(7001, "Show.S02.720p", "2026-12-21 08:30:00")}
  ${rowHtml(7002, "Not.Prewarned", "")}
</tbody></table>`

const PAGE_C = `<table><tbody>
  ${rowHtml(6115, "South.Park.S01.1080p &amp; Extras", "2026-12-20 10:00:00")}
  ${rowHtml(7001, "Show.S02.720p", "2026-12-21 08:30:00")}
  ${rowHtml(7002, "Not.Prewarned", "")}
  ${rowHtml(7003, "Newly.Prewarned", "2026-12-24 11:00:00")}
</tbody></table>`

function tracker(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    name: "Shadow",
    baseUrl: "https://shadow.example.test",
    platformType: "unit3d",
    isActive: true,
    useProxy: false,
    encryptedLoginCredentials: encrypt(JSON.stringify({ username: USERNAME, password: PASSWORD }), KEY),
    ...overrides,
  }
}

const TARGETS = [
  {
    id: 1,
    name: "ntfy alerts",
    type: "ntfy",
    enabled: true,
    encryptedConfig: "x",
    notifyPrewarn: true,
    scope: null,
    includeTrackerName: true,
  },
] as unknown as import("@/lib/db/schema").NotificationTargetRow[]

describe("[PW-monitor] prewarn poll + dedupe", () => {
  beforeEach(() => {
    vi.resetModules()
    fake.state.prewarns.length = 0
    fake.db.insert.mockClear()
  })
  afterEach(() => {
    vi.doUnmock("@/lib/prewarn/unit3d-session")
    vi.doUnmock("@/lib/notifications/dispatch")
  })

  it("[PW-monitor] dispatches only newly inserted prewarns and polls at most every 6 h", async () => {
    let page = PAGE_A
    vi.doMock("@/lib/prewarn/unit3d-session", mockSession(() => page))
    vi.doMock("@/lib/notifications/dispatch", mockDispatch)

    const session = await import("@/lib/prewarn/unit3d-session")
    const dispatch = await import("@/lib/notifications/dispatch")
    let now = T0
    session.prewarnDeps.now = () => now
    const monitor = await import("@/lib/prewarn/monitor")
    monitor.resetPrewarnPollState()

    const fetchMock = session.fetchPrewarnPage as unknown as ReturnType<typeof vi.fn>
    const dispatchMock = dispatch.dispatchPrewarnAlert as unknown as ReturnType<typeof vi.fn>

    await monitor.runPrewarnPoll(tracker() as never, KEY, TARGETS, false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fake.state.prewarns.map((p) => p.torrentId)).toEqual([6115, 7001])
    expect(dispatchMock).toHaveBeenCalledTimes(2)
    expect(dispatchMock.mock.calls.map((c) => (c[1] as { torrentId: number }).torrentId)).toEqual([
      6115, 7001,
    ])
    expect((dispatchMock.mock.calls[0][1] as { name: string }).name).toBe(
      "South.Park.S01.1080p & Extras"
    )
    expect(dispatchMock.mock.calls[0][0]).toEqual({ id: 7, name: "Shadow" })
    expect(dispatchMock.mock.calls[0][2]).toBe(TARGETS)
    expect(dispatchMock.mock.calls[0][3]).toBe(KEY)
    expect(dispatchMock.mock.calls[0][4]).toBe(false)

    // 1 h later: inside the 6 h poll interval → no fetch, no new dispatch
    now = T0 + 60 * 60 * 1000
    await monitor.runPrewarnPoll(tracker() as never, KEY, TARGETS, false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock).toHaveBeenCalledTimes(2)

    // 7 h after the first poll: same page → nothing new
    now = T0 + 7 * 60 * 60 * 1000
    await monitor.runPrewarnPoll(tracker() as never, KEY, TARGETS, false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(dispatchMock).toHaveBeenCalledTimes(2)
    expect(fake.state.prewarns).toHaveLength(2)

    // 13 h after the first poll: a new prewarn (7003) → dispatched once
    now = T0 + 13 * 60 * 60 * 1000
    page = PAGE_C
    await monitor.runPrewarnPoll(tracker() as never, KEY, TARGETS, false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(dispatchMock).toHaveBeenCalledTimes(3)
    expect((dispatchMock.mock.calls[2][1] as { torrentId: number }).torrentId).toBe(7003)
    expect(fake.state.prewarns.map((p) => p.torrentId)).toEqual([6115, 7001, 7003])
  })

  it("[PW-nocreds] only active unit3d trackers with creds and no proxy are polled", async () => {
    vi.doMock("@/lib/prewarn/unit3d-session", mockSession(() => PAGE_A))
    vi.doMock("@/lib/notifications/dispatch", mockDispatch)

    const session = await import("@/lib/prewarn/unit3d-session")
    session.prewarnDeps.now = () => T0
    const monitor = await import("@/lib/prewarn/monitor")
    monitor.resetPrewarnPollState()
    const fetchMock = session.fetchPrewarnPage as unknown as ReturnType<typeof vi.fn>

    const withCreds = tracker()
    const noCreds = tracker({ id: 8, encryptedLoginCredentials: null })
    const proxied = tracker({ id: 9, useProxy: true })
    const xbtit = tracker({ id: 10, platformType: "xbtit" })
    const inactive = tracker({ id: 11, isActive: false })

    for (const t of [noCreds, proxied, xbtit, inactive, withCreds]) {
      await monitor.runPrewarnPoll(t as never, KEY, TARGETS, false)
    }

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(7, "https://shadow.example.test", {
      username: USERNAME,
      password: PASSWORD,
    })
    expect(fake.state.prewarns.map((p) => p.trackerId)).toEqual([7, 7])
  })

  it("[PW-monitor] recordPrewarns returns only the newly inserted rows and skips empty input", async () => {
    const monitor = await import("@/lib/prewarn/monitor")
    fake.db.insert.mockClear()

    expect(
      await monitor.recordPrewarns(7, [
        { torrentId: 1, name: "A", prewarnedAt: "2026-12-20 10:00:00" },
        { torrentId: 2, name: "B", prewarnedAt: "2026-12-20 10:00:00" },
      ])
    ).toEqual([
      { torrentId: 1, name: "A" },
      { torrentId: 2, name: "B" },
    ])
    expect(fake.db.insert).toHaveBeenCalledTimes(1)

    const again = await monitor.recordPrewarns(7, [
      { torrentId: 2, name: "B", prewarnedAt: "2026-12-20 10:00:00" },
      { torrentId: 3, name: "C", prewarnedAt: "2026-12-20 10:00:00" },
    ])
    expect(again).toEqual([{ torrentId: 3, name: "C" }])

    fake.db.insert.mockClear()
    expect(await monitor.recordPrewarns(7, [])).toEqual([])
    expect(fake.db.insert).not.toHaveBeenCalled()
  })
})
