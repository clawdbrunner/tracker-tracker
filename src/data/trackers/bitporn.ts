// src/data/trackers/bitporn.ts

import type { TrackerRegistryEntry } from "@/data/tracker-registry"

export const bitporn: TrackerRegistryEntry = {
  // ── Identity ────────────────────────────────────────────────────────
  slug: "bitporn",
  name: "BitPorn",
  abbreviation: "BP",
  url: "https://bitporn.eu",
  description: "XXX-only private tracker on a custom platform with a JSON API.",

  // ── Platform & API ──────────────────────────────────────────────────
  platform: "bitporn",
  apiPath: "/api/me",

  // ── Content ─────────────────────────────────────────────────────────
  specialty: "XXX",
  contentCategories: ["XXX"],
  language: "English",

  // ── Visual ──────────────────────────────────────────────────────────
  color: "#e0457b",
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
    minimumRatio: 0,
    seedTimeHours: 72,
    loginIntervalDays: 90,
    fulfillmentPeriodHours: 336,
    hnrBanLimit: 5,
  },

  // ── Status ──────────────────────────────────────────────────────────
  warning: false,
  warningNote: "",

  // ── Flags ───────────────────────────────────────────────────────────
  draft: false,
  supportsTransitPapers: false,
}
