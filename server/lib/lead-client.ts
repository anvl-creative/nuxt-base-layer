export interface LeadInput {
  form: string
  data: Record<string, unknown>
  emailStatus?: 'sent' | 'failed'
}

export interface LeadMeta {
  sourceUrl?: string | null
  ip?: string | null
  userAgent?: string | null
}

export interface LeadClientOptions {
  url: string
  token: string
  log?: { warn: (msg: string, extra?: unknown) => void, error: (msg: string, extra?: unknown) => void }
  wait?: (ms: number) => Promise<void>
}

const RETRY_DELAYS = [3_000, 10_000, 30_000]
const MAX_RETRY_AFTER = 60_000
const ATTEMPT_TIMEOUT = 10_000

type Attempt = { ok: true } | { ok: false, retry: boolean, status?: number, error?: string, retryAfter?: number }

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function attempt(url: string, token: string, body: string): Promise<Attempt> {
  try {
    const res = await fetch(`${url}/entries`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT),
    })
    if (res.ok) return { ok: true }

    const retry = res.status === 429 || res.status >= 500
    const retryAfter = Number(res.headers.get('retry-after')) * 1000 || undefined
    return { ok: false, retry, status: res.status, retryAfter }
  }
  catch (err) {
    return { ok: false, retry: true, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Sends one lead with retries. Resolves when stored or given up; never throws. */
export async function sendLead(options: LeadClientOptions, input: LeadInput, meta: LeadMeta): Promise<void> {
  const { url, token, log = console, wait = sleep } = options

  const body = JSON.stringify({
    submission_id: crypto.randomUUID(),
    form: input.form,
    data: input.data,
    source_url: meta.sourceUrl || null,
    ip: meta.ip || null,
    user_agent: meta.userAgent || null,
    email_status: input.emailStatus ?? null,
  })

  let result = await attempt(url, token, body)

  for (const delay of RETRY_DELAYS) {
    if (result.ok || !result.retry) break
    const retryAfter = Math.min(result.retryAfter ?? 0, MAX_RETRY_AFTER)
    await wait(Math.max(delay, retryAfter))
    result = await attempt(url, token, body)
  }

  if (result.ok) return

  log.error(`[leads] Failed to send "${input.form}" lead to the dashboard`, {
    form: input.form,
    status: result.status,
    error: result.error,
    ...(input.emailStatus === 'failed' && { data: input.data }),
  })
}
