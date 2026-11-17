const hits = new Map<string, number[]>()

/** In-memory sliding window, so limits reset on restart and aren't shared across instances. */
export function isRateLimited(key: string, limit = 5, windowMs = 10 * 60_000) {
  const now = Date.now()

  for (const [k, times] of hits) {
    if (times.at(-1)! <= now - windowMs) hits.delete(k)
  }

  const recent = (hits.get(key) ?? []).filter(t => t > now - windowMs)
  if (recent.length >= limit) return true

  recent.push(now)
  hits.set(key, recent)
  return false
}
