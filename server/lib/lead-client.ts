export interface LeadFile {
  data: Uint8Array | Blob
  filename: string
  type?: string
}

export interface LeadInput {
  form: string
  data: Record<string, unknown>
  emailStatus?: 'sent' | 'failed'
  /** File field key → one file or several. Keys must not also be in `data`. */
  files?: Record<string, LeadFile | LeadFile[] | null | undefined>
  /** File field key → max bytes per file; fields left out get DEFAULT_FILE_CAP. */
  caps?: Record<string, number>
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

export const DEFAULT_FILE_CAP = 2.5 * 1024 * 1024
export const TOTAL_FILE_CAP = 15 * 1024 * 1024

const RETRY_DELAYS = [3_000, 10_000, 30_000]
const MAX_RETRY_AFTER = 60_000
const ATTEMPT_TIMEOUT = 10_000
/** Uploads wait longer: the dashboard stores every file in S3 before it replies. */
const UPLOAD_ATTEMPT_TIMEOUT = 60_000

type Attempt = { ok: true } | { ok: false, retry: boolean, status?: number, error?: string, retryAfter?: number }
type Request = { body: BodyInit, headers: Record<string, string>, timeout: number }
type FileInput = Pick<LeadInput, 'files' | 'caps'> & Partial<Pick<LeadInput, 'data'>>

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const fileSize = (file: LeadFile) => file.data instanceof Blob ? file.data.size : file.data.byteLength

/** The input's files grouped by field, without empty entries (an unfilled file input). */
function leadFiles(input: FileInput): [string, LeadFile[]][] {
  return Object.entries(input.files ?? {})
    .map(([key, value]): [string, LeadFile[]] => [key, [value ?? []].flat().filter(f => f.filename || fileSize(f) > 0)])
    .filter(([, files]) => files.length > 0)
}

const capFor = (input: FileInput, key: string) => input.caps?.[key] ?? DEFAULT_FILE_CAP

/**
 * Why the input's files would be rejected by the dashboard (a cap or the 15 MiB total broken, a file key
 * also in `data`, a cap that isn't a positive whole number), or null when they fit. Routes call it with
 * the whole input to reject the visitor before sending email.
 */
export function checkLeadFiles(input: FileInput): { field?: string, message: string } | null {
  let total = 0
  for (const [key, files] of leadFiles(input)) {
    if (input.data && Object.hasOwn(input.data, key)) return { field: key, message: `${key} is both a file field and a data key` }
    const cap = capFor(input, key)
    if (!Number.isInteger(cap) || cap <= 0) return { field: key, message: `The cap for ${key} must be a positive whole number of bytes` }
    for (const file of files) {
      const size = fileSize(file)
      if (size > cap) return { field: key, message: `${file.filename} is over the ${cap}-byte limit for ${key}` }
      total += size
    }
  }
  return total > TOTAL_FILE_CAP ? { message: `Files together are over the ${TOTAL_FILE_CAP}-byte total` } : null
}

function buildRequest(id: string, input: LeadInput, meta: LeadMeta, token: string): Request {
  const auth = { Authorization: `Bearer ${token}` }
  const files = leadFiles(input)

  if (!files.length) {
    return {
      timeout: ATTEMPT_TIMEOUT,
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        submission_id: id,
        form: input.form,
        data: input.data,
        source_url: meta.sourceUrl || null,
        ip: meta.ip || null,
        user_agent: meta.userAgent || null,
        email_status: input.emailStatus ?? null,
      }),
    }
  }

  // The contract requires every text part before the first file part
  const body = new FormData()
  body.append('submission_id', id)
  body.append('form', input.form)
  body.append('data', JSON.stringify(input.data))
  body.append('caps', JSON.stringify(Object.fromEntries(files.map(([key]) => [key, capFor(input, key)]))))
  const optional = { source_url: meta.sourceUrl, ip: meta.ip, user_agent: meta.userAgent, email_status: input.emailStatus }
  for (const [name, value] of Object.entries(optional)) {
    if (value) body.append(name, value)
  }
  for (const [key, list] of files) {
    for (const file of list) {
      const blob = file.data instanceof Blob ? file.data : new Blob([new Uint8Array(file.data)], { type: file.type })
      body.append(key, blob, file.filename)
    }
  }
  return { timeout: UPLOAD_ATTEMPT_TIMEOUT, headers: auth, body }
}

async function attempt(url: string, { timeout, ...request }: Request): Promise<Attempt> {
  try {
    const res = await fetch(`${url}/entries`, {
      method: 'POST',
      ...request,
      signal: AbortSignal.timeout(timeout),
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
  const id = crypto.randomUUID()

  const logFailure = (result: { status?: number, error?: string }) => log.error(`[leads] Failed to send "${input.form}" lead to the dashboard`, {
    form: input.form,
    ...result,
    ...(input.emailStatus === 'failed' && { data: input.data }),
  })

  const breach = checkLeadFiles(input)
  if (breach) return logFailure({ error: breach.message })

  const request = buildRequest(id, input, meta, token)
  let result = await attempt(url, request)

  for (const delay of RETRY_DELAYS) {
    if (result.ok || !result.retry) break
    const retryAfter = Math.min(result.retryAfter ?? 0, MAX_RETRY_AFTER)
    await wait(Math.max(delay, retryAfter))
    result = await attempt(url, request)
  }

  if (result.ok) return
  logFailure({ status: result.status, error: result.error })
}
