// src/lib/__tests__/seed-guard-poll.test.ts

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encrypt } from "@/lib/crypto"

const KEY = Buffer.from("abcd1234".repeat(8), "hex")
const TOPIC_URL = "https://ntfy.example.com/tt-alerts"
const TOPIC_B_URL = "https://ntfy.example.com/tt-alerts-b"
const CLIENT_ID = 1
const CLIENT_BASE_URL = "http://qbt.example.test:8080"

type CachedTorrent = {
  hash: string
  name: string
  state: string
  tags: string
  ratio: number
  seedingTime: number
  completedAt: number
}

type StoreTorrent = { hash: string; name?: string; state: string; tags: string }

const H1: CachedTorrent = {
  hash: "a".repeat(40),
  name: "Show.S01E01.1080p",
  state: "uploading",
  tags: "shadow, cross-seed",
  ratio: 0.2,
  seedingTime: 36000,
  completedAt: 1798000000,
}

const H2: CachedTorrent = {
  hash: "c".repeat(40),
  name: "Show.S02E01.1080p",
  state: "uploading",
  tags: "shadow, cross-seed",
  ratio: 0.1,
  seedingTime: 18000,
  completedAt: 1798000500,
}

const TRACKER = {
  id: 7,
  name: "Shadow",
  qbtTag: "shadow",
  seedRule: { minSeedHours: 72, minRatio: 1.0, satisfiedBy: "either" as const },
}

function makeTarget(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "ntfy A",
    type: "ntfy",
    enabled: true,
    encryptedConfig: encrypt(JSON.stringify({ topicUrl: TOPIC_URL }), KEY),
    notifyRatioDrop: false,
    notifyHitAndRun: false,
    notifyTrackerDown: false,
    notifyBufferMilestone: false,
    notifyWarned: false,
    notifyRatioDanger: false,
    notifyZeroSeeding: false,
    notifyRankChange: false,
    notifyAnniversary: false,
    notifyBonusCap: false,
    notifyVipExpiring: false,
    notifyUnsatisfiedLimit: false,
    notifyActiveHnrs: false,
    notifyDownloadDisabled: false,
    notifyPrewarn: false,
    notifySeedRule: true,
    thresholds: null,
    includeTrackerName: true,
    scope: null as number[] | null,
    lastDeliveryStatus: null,
    lastDeliveryAt: null,
    lastDeliveryError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

const fake = vi.hoisted(() => {
  const state = {
    cache: null as CachedTorrent[] | null,
    store: [] as StoreTorrent[],
    delta: { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [] as string[] },
    trackers: [] as Array<Record<string, unknown>>,
    targets: [] as Array<Record<string, unknown>>,
    alerts: [] as Array<{ clientId: number; hash: string; reason: string; trackerId: number | null }>,
  }

  const downloadClients = { id: "dc.id", enabled: "dc.enabled", cachedTorrents: "dc.cachedTorrents" }
  const trackers = { id: "t.id", name: "t.name", qbtTag: "t.qbtTag", seedRule: "t.seedRule" }
  const notificationTargets = { id: "nt.id", enabled: "nt.enabled" }
  const torrentGuardAlerts = {
    id: "tga.id",
    clientId: "tga.clientId",
    hash: "tga.hash",
    reason: "tga.reason",
  }
  const clientSnapshots = { clientId: "cs.clientId" }
  const torrentDailyCheckpoints = { clientId: "tdc.clientId" }

  function awaitable<T extends object>(value: T, rows: unknown[]) {
    const resolved = Promise.resolve(rows)
    return new Proxy(value, {
      get(target, prop, receiver) {
        if (prop === "then") return resolved.then.bind(resolved)
        return Reflect.get(target, prop, receiver)
      },
    })
  }

  function selectChain(rows: unknown[]) {
    const limit = vi.fn(async () => rows)
    const where = vi.fn(() => awaitable({ limit, orderBy }, rows))
    const from = vi.fn(() => awaitable({ where }, rows))
    const orderBy = vi.fn(async () => rows)
    return { from, where, limit, orderBy }
  }

  function fromAnyTable(table: unknown) {
    if (table === downloadClients) {
      return selectChain([
        {
          id: CLIENT_ID,
          name: "qBittorrent Private",
          type: "qbittorrent",
          enabled: true,
          host: "qbt.example.test",
          port: 8080,
          useSsl: false,
          encryptedUsername: "enc-user",
          encryptedPassword: "enc-pass",
          crossSeedTags: [],
          lastError: null,
          pollIntervalSeconds: 300,
          lastPolledAt: null,
          cachedTorrents: state.cache,
        },
      ])
    }
    if (table === trackers) return selectChain(state.trackers)
    if (table === notificationTargets) return selectChain(state.targets)
    return selectChain([])
  }

  const db = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => fromAnyTable(table)),
    })),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const rows = Array.isArray(vals) ? vals : [vals]
        if (table === torrentGuardAlerts) {
          const inserted: Array<{ id: number }> = []
          for (const row of rows) {
            const dup = state.alerts.some(
              (a) =>
                a.clientId === row.clientId && a.hash === row.hash && a.reason === row.reason
            )
            if (!dup) {
              state.alerts.push({
                clientId: row.clientId as number,
                hash: row.hash as string,
                reason: row.reason as string,
                trackerId: (row.trackerId as number | null) ?? null,
              })
              inserted.push({ id: state.alerts.length })
            }
          }
          return Object.assign(Promise.resolve(inserted), {
            onConflictDoNothing: vi.fn(() => ({
              returning: vi.fn(async () => inserted),
            })),
          })
        }
        const result = Promise.resolve(undefined)
        return Object.assign(result, {
          onConflictDoNothing: vi.fn(async () => undefined),
        })
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((vals: Record<string, unknown>) => ({
        where: vi.fn(async () => {
          if (table === downloadClients && "cachedTorrents" in vals) {
            state.cache = vals.cachedTorrents as CachedTorrent[] | null
          }
          return undefined
        }),
      })),
    })),
    delete: vi.fn(),
  }

  return {
    state,
    db,
    downloadClients,
    trackers,
    notificationTargets,
    torrentGuardAlerts,
    clientSnapshots,
    torrentDailyCheckpoints,
  }
})

const adapterMethods = vi.hoisted(() => {
  return {
    testConnection: vi.fn(async () => undefined),
    getTorrents: vi.fn(async () => []),
    getTransferInfo: vi.fn(async () => ({ uploadSpeed: 0, downloadSpeed: 0 })),
    getDeltaSync: vi.fn(async () => fake.state.delta),
    dispose: vi.fn(),
  }
})

vi.mock("@/lib/db", () => ({ db: fake.db }))
vi.mock("@/lib/db/schema", () => ({
  downloadClients: fake.downloadClients,
  trackers: fake.trackers,
  notificationTargets: fake.notificationTargets,
  torrentGuardAlerts: fake.torrentGuardAlerts,
  clientSnapshots: fake.clientSnapshots,
  torrentDailyCheckpoints: fake.torrentDailyCheckpoints,
  appSettings: { id: "as.id" },
  clientUptimeBuckets: { bucketTs: "cub.bucketTs" },
}))
vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
vi.mock("node-cron", () => ({
  default: { schedule: vi.fn(() => ({ stop: vi.fn() })) },
}))
vi.mock("@/lib/download-clients", () => {
  const mockAdapter = {
    type: "qbittorrent" as const,
    baseUrl: CLIENT_BASE_URL,
    ...adapterMethods,
  }
  return {
    createAdapterForClient: vi.fn(() => mockAdapter),
    getFilteredTorrents: vi.fn((_url: string, pred: (t: StoreTorrent) => boolean) =>
      fake.state.store.filter(pred)
    ),
    applyMaindataUpdate: vi.fn(),
    getStoreRevision: vi.fn(() => 1),
    replaceStoreTorrents: vi.fn((_url: string, torrents: StoreTorrent[]) => {
      fake.state.store = [...torrents]
    }),
    slimTorrentForCache: vi.fn((t: StoreTorrent) => t),
    aggregateByTag: vi.fn(() => ({ totalSeedingCount: 0, totalLeechingCount: 0, tagStats: [] })),
    pushSpeedSnapshot: vi.fn(),
    clearSpeedCache: vi.fn(),
    clearAllSessions: vi.fn(),
    clearAllStores: vi.fn(),
    isStoreInitialized: vi.fn(() => true),
    resetStore: vi.fn(),
    CLIENT_CONNECTION_COLUMNS: {},
  }
})

type FetchMock = ReturnType<typeof vi.fn>

function failClosedFetch(): FetchMock {
  const fn = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input)
    if (url === TOPIC_URL || url === TOPIC_B_URL) {
      return new Response("ok", { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

function postsTo(fetchMock: FetchMock, url: string): Array<[string, RequestInit]> {
  return fetchMock.mock.calls.filter((c) => String(c[0]) === url) as Array<[string, RequestInit]>
}

function resetFake() {
  fake.state.cache = [H1]
  fake.state.store = []
  fake.state.delta = { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [] }
  fake.state.trackers = [TRACKER]
  fake.state.targets = [makeTarget()]
  fake.state.alerts = []
  for (const fn of Object.values(adapterMethods)) fn.mockClear()
}

describe("deepPollClient seed-rule guard", () => {
  beforeEach(() => {
    resetFake()
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("[SG-poll] removed torrent writes a cache without it and sends one ntfy POST priority 5", async () => {
    const fetchMock = failClosedFetch()
    fake.state.store = []
    fake.state.delta = { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [H1.hash] }
    const { deepPollClient } = await import("@/lib/download-client-scheduler")

    await deepPollClient(CLIENT_ID, KEY, ["shadow"])

    expect(fake.state.cache).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(TOPIC_URL)
    const headers = init.headers as Record<string, string>
    expect(headers.Title).toBe("Seed Rule Violation")
    expect(headers.Priority).toBe("5")
    expect(String(init.body)).toContain("Show.S01E01.1080p")
    expect(String(init.body)).toContain("removed")
  })

  it("[SG-dedupe] the same removal seen on two consecutive polls sends one POST and one dedupe row", async () => {
    const fetchMock = failClosedFetch()
    fake.state.store = []
    fake.state.delta = { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [H1.hash] }
    const { deepPollClient } = await import("@/lib/download-client-scheduler")

    await deepPollClient(CLIENT_ID, KEY, ["shadow"])
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fake.state.cache = [H1]
    await deepPollClient(CLIENT_ID, KEY, ["shadow"])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fake.state.alerts).toHaveLength(1)
    expect(fake.state.alerts[0]).toMatchObject({ clientId: CLIENT_ID, hash: H1.hash, reason: "removed" })
  })

  it("[SG-untagged] a torrent that lost the tracker tag sends one POST priority 3", async () => {
    const fetchMock = failClosedFetch()
    fake.state.store = [{ hash: H1.hash, name: H1.name, state: "uploading", tags: "cross-seed" }]
    fake.state.delta = { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [] }
    const { deepPollClient } = await import("@/lib/download-client-scheduler")

    await deepPollClient(CLIENT_ID, KEY, ["shadow"])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(TOPIC_URL)
    const headers = init.headers as Record<string, string>
    expect(headers.Priority).toBe("3")
    expect(String(init.body)).toContain("Show.S01E01.1080p")
  })

  it("[SG-notify] only targets with notifySeedRule get the POST, and none get it when both are off", async () => {
    const fetchMock = failClosedFetch()
    fake.state.store = []
    fake.state.delta = { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [H1.hash] }
    fake.state.targets = [
      makeTarget({ id: 1, notifySeedRule: false }),
      makeTarget({
        id: 2,
        name: "ntfy B",
        notifySeedRule: true,
        encryptedConfig: encrypt(JSON.stringify({ topicUrl: TOPIC_B_URL }), KEY),
      }),
    ]
    const { deepPollClient } = await import("@/lib/download-client-scheduler")

    await deepPollClient(CLIENT_ID, KEY, ["shadow"])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe(TOPIC_B_URL)
    expect(fake.state.alerts).toHaveLength(1)

    fake.state.targets = [
      makeTarget({ id: 1, notifySeedRule: false }),
      makeTarget({
        id: 2,
        name: "ntfy B",
        notifySeedRule: false,
        encryptedConfig: encrypt(JSON.stringify({ topicUrl: TOPIC_B_URL }), KEY),
      }),
    ]
    fake.state.cache = [H2]
    fake.state.store = []
    fake.state.delta = { rid: 3, fullUpdate: false, torrents: {}, torrentsRemoved: [H2.hash] }

    await deepPollClient(CLIENT_ID, KEY, ["shadow"])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fake.state.alerts).toHaveLength(1)
  })

  it("[SG-noqbt] the removal alert is sent and the poll only reads getDeltaSync + getTransferInfo", async () => {
    const fetchMock = failClosedFetch()
    fake.state.store = []
    fake.state.delta = { rid: 2, fullUpdate: false, torrents: {}, torrentsRemoved: [H1.hash] }
    const { deepPollClient } = await import("@/lib/download-client-scheduler")

    await deepPollClient(CLIENT_ID, KEY, ["shadow"])

    expect(postsTo(fetchMock, TOPIC_URL)).toHaveLength(1)
    expect(adapterMethods.getDeltaSync).toHaveBeenCalledTimes(1)
    expect(adapterMethods.getTransferInfo).toHaveBeenCalledTimes(1)
    expect(adapterMethods.getTorrents).not.toHaveBeenCalled()
    expect(adapterMethods.testConnection).not.toHaveBeenCalled()
    expect(adapterMethods.dispose).not.toHaveBeenCalled()
    const qbtFetches = fetchMock.mock.calls.filter((c) =>
      String(c[0]).startsWith("http://qbt.example.test")
    )
    expect(qbtFetches).toHaveLength(0)
  })

  it("[SG-payload] ntfy payload for seed_rule_violation maps title, priority and rule", async () => {
    const { buildNtfyMessage } = await import("@/lib/notifications/payload")
    const removed = buildNtfyMessage({
      eventType: "seed_rule_violation",
      trackerName: "Shadow",
      includeTrackerName: true,
      storeUsernames: false,
      data: {
        name: H1.name,
        reason: "removed",
        seededHours: 10,
        ratio: 0.2,
        rule: TRACKER.seedRule,
      },
    })
    expect(removed.priority).toBe(5)
    expect(removed.title).toBe("Seed Rule Violation")
    expect(removed.body).toContain("72 h")
    expect(removed.body).toContain("ratio 1")
    expect(removed.body).toContain("Show.S01E01.1080p")

    const untagged = buildNtfyMessage({
      eventType: "seed_rule_violation",
      trackerName: "Shadow",
      includeTrackerName: true,
      storeUsernames: false,
      data: {
        name: H1.name,
        reason: "untagged",
        seededHours: 10,
        ratio: 0.2,
        rule: TRACKER.seedRule,
      },
    })
    expect(untagged.priority).toBe(3)
    expect(untagged.body).toContain("untagged")
    expect(untagged.body).toContain("72 h")
  })
})
