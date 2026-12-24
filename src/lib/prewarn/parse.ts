// src/lib/prewarn/parse.ts
//
// Functions: parsePrewarnRows, decodeEntities

export interface PrewarnRow {
  torrentId: number
  name: string
  prewarnedAt: string
}

const ROW_RE = /<tr\b[^>]*\bdata-history-id\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/tr>/gi
const NAME_RE = /<a\b[^>]*\bclass\s*=\s*"[^"]*\buser-torrents__name\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i
const PREWARN_CELL_RE =
  /<td\b[^>]*\bclass\s*=\s*"[^"]*\buser-torrents__prewarned-at\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i
const TIME_RE = /<time\b[^>]*\bdatetime\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/time>/i

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#039": "'",
  "#39": "'",
}

function decodeEntities(text: string): string {
  return text.replace(/&(#0*39|amp|lt|gt|quot|#39);/g, (match, name: string) => {
    const key = /^#0*39$/.test(name) ? "#39" : name
    return NAMED_ENTITIES[key] ?? match
  })
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, " ")
}

export function parsePrewarnRows(html: string): PrewarnRow[] {
  const rows: PrewarnRow[] = []
  if (!html) return rows

  for (const match of html.matchAll(ROW_RE)) {
    const rawId = (match[1] ?? "").trim()
    if (!/^\d+$/.test(rawId)) continue
    const torrentId = Number.parseInt(rawId, 10)
    if (!Number.isSafeInteger(torrentId) || torrentId <= 0) continue

    const rowHtml = match[2] ?? ""
    const cellMatch = rowHtml.match(PREWARN_CELL_RE)
    if (!cellMatch) continue

    const timeMatch = (cellMatch[1] ?? "").match(TIME_RE)
    if (!timeMatch) continue
    const datetime = (timeMatch[1] ?? "").trim()
    const timeText = stripTags(timeMatch[2] ?? "")
      .replace(/\s+/g, " ")
      .trim()
    if (!datetime || timeText.toUpperCase() === "N/A") continue

    const nameMatch = rowHtml.match(NAME_RE)
    if (!nameMatch) continue
    const name = decodeEntities(stripTags(nameMatch[1] ?? "")).replace(/\s+/g, " ").trim()
    if (!name) continue

    rows.push({ torrentId, name, prewarnedAt: datetime })
  }

  return rows
}
