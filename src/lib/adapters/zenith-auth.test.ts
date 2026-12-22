// src/lib/adapters/zenith-auth.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildFetchOptions } from "./index"
import { Unit3dAdapter } from "./unit3d"

describe("Zenith UNIT3D auth", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("sends Authorization: Bearer and no api_token query for znth.cx", async () => {
    const token = "dummy-zenith-token-0000"
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        username: "JohnDoe",
        group: "Power User",
        uploaded: "500.25 GiB",
        downloaded: "125.50 GiB",
        ratio: "3.99",
        buffer: "374.75 GiB",
        seeding: 156,
        leeching: 2,
        seedbonus: "12500.00",
        hit_and_runs: 0,
      }),
    } as Response)

    const opts = buildFetchOptions("https://znth.cx")
    await new Unit3dAdapter().fetchStats("https://znth.cx", token, "/api/user", opts)

    const [calledUrl, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).not.toContain("api_token")
    expect(calledUrl).not.toContain(token)
    const headers = init.headers as Record<string, string>
    expect(headers.Authorization).toBe(`Bearer ${token}`)
  })

  it("registry entry resolves to bearer", () => {
    expect(buildFetchOptions("https://znth.cx").unit3dAuthStyle).toBe("bearer")
  })
})
