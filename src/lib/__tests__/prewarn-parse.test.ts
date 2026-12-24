// src/lib/__tests__/prewarn-parse.test.ts

import { describe, expect, it } from "vitest"
import { parsePrewarnRows } from "@/lib/prewarn/parse"

const USER_TORRENTS_HTML = `
<table>
  <tbody>
    <tr x-data="userHistory" data-history-id="6115">
      <td class="user-torrents__name">
        <a class="user-torrents__name" href="https://shadow.example.test/torrents/6115">South.Park.S01.1080p &amp; Extras</a>
      </td>
      <td class="user-torrents__prewarned-at">
        <time datetime="2026-12-20 10:00:00" title="2026-12-20 10:00:00">2026-12-20</time>
      </td>
    </tr>
    <tr x-data="userHistory" data-history-id="7001">
      <td class="user-torrents__name">
        <a class="user-torrents__name" href="https://shadow.example.test/torrents/7001">Show.S02.720p &lt;Repack&gt;</a>
      </td>
      <td class="user-torrents__prewarned-at">
        <time datetime="2026-12-21 08:30:00" title="2026-12-21 08:30:00">2026-12-21</time>
      </td>
    </tr>
    <tr x-data="userHistory" data-history-id="7002">
      <td class="user-torrents__name">
        <a class="user-torrents__name" href="https://shadow.example.test/torrents/7002">Not.Prewarned</a>
      </td>
      <td class="user-torrents__prewarned-at">
        <time datetime="" title="">N/A</time>
      </td>
    </tr>
  </tbody>
</table>
`

describe("[PW-parse] parsePrewarnRows", () => {
  it("[PW-parse] returns exactly the two prewarned rows with decoded names", () => {
    const rows = parsePrewarnRows(USER_TORRENTS_HTML)
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.torrentId)).toEqual([6115, 7001])
    expect(rows[0].name).toBe("South.Park.S01.1080p & Extras")
    expect(rows[0].prewarnedAt).toBe("2026-12-20 10:00:00")
    expect(rows[1].name).toBe("Show.S02.720p <Repack>")
    expect(rows[1].prewarnedAt).toBe("2026-12-21 08:30:00")
  })

  it("[PW-parse] excludes the N/A row", () => {
    const rows = parsePrewarnRows(USER_TORRENTS_HTML)
    expect(rows.some((r) => r.torrentId === 7002)).toBe(false)
    expect(rows).toHaveLength(2)
  })

  it("[PW-parse] returns [] for empty or garbage HTML", () => {
    expect(parsePrewarnRows("")).toEqual([])
    expect(parsePrewarnRows("<html><body><p>nothing here</p></body></html>")).toEqual([])
  })

  it("[PW-parse] skips rows with a non-numeric data-history-id", () => {
    const html = `
      <tr x-data="userHistory" data-history-id="abc">
        <td><a class="user-torrents__name" href="https://shadow.example.test/torrents/abc">Bad.Id</a></td>
        <td class="user-torrents__prewarned-at"><time datetime="2026-12-20 10:00:00">2026-12-20</time></td>
      </tr>
      <tr x-data="userHistory" data-history-id="6115">
        <td><a class="user-torrents__name" href="https://shadow.example.test/torrents/6115">Good.Id</a></td>
        <td class="user-torrents__prewarned-at"><time datetime="2026-12-20 10:00:00">2026-12-20</time></td>
      </tr>
    `
    const rows = parsePrewarnRows(html)
    expect(rows).toHaveLength(1)
    expect(rows[0].torrentId).toBe(6115)
    expect(rows[0].name).toBe("Good.Id")
  })

  it("[PW-parse] decodes quote and apostrophe entities and trims the name", () => {
    const html = `
      <tr x-data="userHistory" data-history-id="42">
        <td><a class="user-torrents__name" href="https://shadow.example.test/torrents/42">  It&#039;s &quot;Quoted&quot; &#39;x&#39;  </a></td>
        <td class="user-torrents__prewarned-at"><time datetime="2026-12-22 00:00:00">2026-12-22</time></td>
      </tr>
    `
    const rows = parsePrewarnRows(html)
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe(`It's "Quoted" 'x'`)
  })
})
