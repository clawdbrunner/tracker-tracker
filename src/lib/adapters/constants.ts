// src/lib/adapters/constants.ts

export const VALID_PLATFORM_TYPES = [
  "unit3d",
  "gazelle",
  "rutracker",
  "ggn",
  "nebulance",
  "mam",
  "avistaz",
  "digitalcore",
  "custom",
  "xbtit",
  "btn",
  "iptorrents",
  "torrentleech",
  "bitporn",
  "pussytorrents",
] as const
export type PlatformType = (typeof VALID_PLATFORM_TYPES)[number]

export const MAM_BONUS_CAP = 99999

export const DEFAULT_API_PATHS: Record<string, string> = {
  unit3d: "/api/user",
  gazelle: "/ajax.php",
  rutracker: "/forum/profile.php",
  ggn: "/api.php",
  nebulance: "/api.php",
  mam: "/jsonLoad.php",
  xbtit: "/index.php",
  avistaz: "/profile",
  digitalcore: "/api/v1/status",
  btn: "https://api.broadcasthe.net/",
  iptorrents: "/profile",
  torrentleech: "/profile",
  bitporn: "/api/me",
  pussytorrents: "/profile",
}
