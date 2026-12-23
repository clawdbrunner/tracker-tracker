// src/data/trackers/hdspace.ts

import type { TrackerRegistryEntry } from "@/data/tracker-registry"

export const hdspace: TrackerRegistryEntry = {
  // ── Identity ────────────────────────────────────────────────────────
  slug: "hdspace",
  name: "HD-Space",
  abbreviation: "HDS",
  url: "https://hd-space.org",
  description:
    "HD-only private tracker (movies, TV, lossless music, HD apps) running xbtit; ratio must stay at or above 1.0 at all times.",

  // ── Platform & API ──────────────────────────────────────────────────
  platform: "xbtit",
  apiPath: "/index.php",

  // ── Content ─────────────────────────────────────────────────────────
  specialty: "HD Movies / TV",
  contentCategories: ["Movies", "TV", "Music"],
  language: "English",

  // ── Visual ──────────────────────────────────────────────────────────
  color: "#1e88e5",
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
    minimumRatio: 1.0,
    seedTimeHours: 48,
    loginIntervalDays: 90,
  },

  // ── Status ──────────────────────────────────────────────────────────
  warning: false,
  warningNote: "",

  // ── Flags ───────────────────────────────────────────────────────────
  draft: false,
  supportsTransitPapers: false,
}
