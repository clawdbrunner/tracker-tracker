// src/lib/notifications/validate.ts
//
// Functions: validateNotificationConfig

import { isUnsafeNetworkHost } from "@/lib/network"
import {
  DISCORD_WEBHOOK_RE,
  type NotificationTargetType,
  SUPPORTED_NOTIFICATION_TYPES,
} from "@/lib/notifications/types"

const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Validates a notification config object for a given type.
 * Returns null if valid, or an error message string if invalid.
 */
export function validateNotificationConfig(
  type: NotificationTargetType,
  config: Record<string, unknown>
): string | null {
  if (!(SUPPORTED_NOTIFICATION_TYPES as readonly string[]).includes(type)) {
    return `${type} notifications are not yet supported`
  }

  switch (type) {
    case "discord": {
      const url = config.webhookUrl
      if (typeof url !== "string" || !url.trim()) {
        return "Discord config requires a webhookUrl string"
      }
      if (!DISCORD_WEBHOOK_RE.test(url.trim())) {
        return "Invalid Discord webhook URL - must match https://discord.com/api/webhooks/{id}/{token}"
      }
      // Defense-in-depth SSRF check
      try {
        if (isUnsafeNetworkHost(new URL(url.trim()).hostname)) {
          return "Webhook URL points to a private or reserved network address"
        }
      } catch {
        return "Invalid webhook URL format"
      }
      return null
    }
    case "ntfy": {
      const topicUrl = config.topicUrl
      if (typeof topicUrl !== "string" || !topicUrl.trim()) {
        return "ntfy config requires a topicUrl string"
      }
      let parsed: URL
      try {
        parsed = new URL(topicUrl.trim())
      } catch {
        return "Invalid ntfy topicUrl format"
      }
      if (parsed.protocol !== "https:") return "ntfy topicUrl must use https"
      if (parsed.username || parsed.password) {
        return "ntfy topicUrl must not include userinfo"
      }
      if (parsed.search) return "ntfy topicUrl must not include a query string"
      if (parsed.hash) return "ntfy topicUrl must not include a fragment"
      if (isUnsafeNetworkHost(parsed.hostname))
        return "ntfy topicUrl points to a private or reserved network address"
      const segments = parsed.pathname.split("/").filter((seg) => seg.length > 0)
      if (segments.length !== 1 || !NTFY_TOPIC_RE.test(segments[0])) {
        return "ntfy topicUrl must contain exactly one topic segment"
      }
      if ("token" in config && config.token !== undefined) {
        const token = config.token
        if (
          typeof token !== "string" ||
          token.length < 1 ||
          token.length > 200 ||
          /\s/.test(token)
        ) {
          return "ntfy token must be 1-200 characters with no whitespace"
        }
      }
      return null
    }
    default:
      return `Unsupported notification type: ${type}`
  }
}
