// src/data/trackers/pussytorrents.ts

import type { TrackerRegistryEntry } from "@/data/tracker-registry"

export const pussytorrents: TrackerRegistryEntry = {
  // ── Identity ────────────────────────────────────────────────────────
  slug: "pussytorrents",
  name: "PussyTorrents",
  abbreviation: "PT",
  url: "https://pussytorrents.org",
  description:
    "Semi-private XXX tracker on a TorrentLeech-style site engine; no public API, stats are read from the profile page.",

  // ── Platform & API ──────────────────────────────────────────────────
  platform: "pussytorrents",
  apiPath: "/profile",

  // ── Content ─────────────────────────────────────────────────────────
  specialty: "XXX",
  contentCategories: ["XXX"],
  language: "English",

  // ── Visual ──────────────────────────────────────────────────────────
  color: "#d81b60",
  logo: "",

  // ── External Links ──────────────────────────────────────────────────
  trackerHubSlug: "",
  statusPageUrl: "",

  // ── Community ───────────────────────────────────────────────────────
  userClasses: [],
  releaseGroups: [],
  bannedGroups: [],
  notableMembers: [],

  // ── Rules ───────────────────────────────────────────────────────────
  rules: {
    minimumRatio: 0.4,
    seedTimeHours: 60,
    loginIntervalDays: 0,
  },

  // ── Status ──────────────────────────────────────────────────────────
  warning: false,
  warningNote: "",

  // ── Flags ───────────────────────────────────────────────────────────
  draft: false,
  supportsTransitPapers: false,
}
