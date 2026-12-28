// ── Short-lived response cache for GET /api/staff/users ──
// Prevents hammering Clerk when the frontend polls every 5s.
// Cache is scoped by (query, category) and only stores successful auth'd responses.
// TTL is intentionally short (8s) — just long enough to deduplicate rapid polls.
export const STAFF_USERS_CACHE_TTL_MS = 8_000
type CacheEntry = { expiresAt: number; response: Response }
export const staffUsersCache = new Map<string, CacheEntry>()

export const clearStaffUsersCache = () => {
  staffUsersCache.clear()
}
