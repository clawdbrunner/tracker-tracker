// src/data/trackers/rutracker.ts

import type { TrackerRegistryEntry } from "@/data/tracker-registry"

export const rutracker: TrackerRegistryEntry = {
  // ── Identity ────────────────────────────────────────────────────────
  slug: "rutracker",
  name: "RuTracker",
  abbreviation: "RT",
  url: "https://rutracker.org",
  description:
    "Large Russian general tracker with a phpBB forum and tracker. Broad content library across most categories, Russian-language pages.",

  // ── Platform & API ──────────────────────────────────────────────────
  platform: "rutracker",
  apiPath: "/forum/profile.php",

  // ── Content ─────────────────────────────────────────────────────────
  specialty: "General",
  contentCategories: ["Movies", "TV", "Games", "Music", "Apps", "Books"],
  language: "Russian",

  // ── Visual ──────────────────────────────────────────────────────────
  color: "#3a6ea5",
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
    seedTimeHours: 0,
    loginIntervalDays: 0,
  },

  // ── Status ──────────────────────────────────────────────────────────
  warning: false,
  warningNote: "",

  // ── Flags ───────────────────────────────────────────────────────────
  draft: false,
  supportsTransitPapers: false,
  profileUrlPattern: "/forum/profile.php?mode=viewprofile&u={id}",
}
