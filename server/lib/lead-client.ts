// The lead client for the ANVL leads dashboard's ingest contract. Framework-free (only `fetch`,
// `FormData`, `Blob`, `AbortSignal` and `crypto.randomUUID`), so non-Nuxt sites can copy this file
// unchanged from a release tag. The Nuxt adapter is server/utils/submitLead.ts.
//
// Files totalling 15 MiB or less attach to the lead post (attach mode). Over that, a route calls
// prepareLeadFiles() before its email: every file is uploaded (POST /entries/files) and kept
// (POST /entries/files/keep), the email carries download links, and the lead post carries the
// upload objects. The third failed attempt for a dashboard reason by one visitor on one form
// within an hour takes the email fallback instead of failing again.

export interface LeadFile {
  data: Uint8Array | Blob
  filename: string
  type?: string
}

/** One upload-first file, as `POST /entries/files` returns it. */
export interface UploadedFile {
  id: string
  filename: string
  type: string
  size: number
  url: string
}

export interface LeadInput {
  form: string
  /** The submitted fields. An upload-first field holds its upload objects (UploadedFile[]). */
  data: Record<string, unknown>
  emailStatus?: 'sent' | 'failed'
  /** File field key → one file or several. Keys must not also be in `data`. */
  files?: Record<string, LeadFile | LeadFile[] | null | undefined>
  /** File field key → max bytes per file; fields left out get DEFAULT_FILE_CAP. */
  caps?: Record<string, number>
  /**
   * Generated once per submission and shared by every upload, keep and the lead post. Left out,
   * the lead post makes its own, which is fine only for a submission with no uploads.
   */
  submissionId?: string
  /** Only on an upload-first fallback lead with a file that was not delivered. */
  filesStatus?: 'incomplete'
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
  /** Clock for the upload-first time budget; tests pass a fake one. */
  now?: () => number
}

export const DEFAULT_FILE_CAP = 2.5 * 1024 * 1024
/** At or under this total a submission's files attach; over it they all go upload-first. */
export const TOTAL_FILE_CAP = 15 * 1024 * 1024
/** Production's per-file ceiling (LEADS_MAX_UPLOAD), under Cloudflare's 100 MB body limit. */
export const MAX_UPLOAD = 95 * 1024 * 1024
/** The contract's file types, compared on the last extension only, case-insensitively. */
export const FILE_EXTENSIONS = [
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'rtf', 'odt', 'ods',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'tif', 'tiff',
  'dxf', 'dwg', 'step', 'stp', 'iges', 'igs', 'sldprt', 'sldasm', 'slddrw', 'stl', 'zip',
]
/** The counted upload-first failure that takes the email fallback. */
export const FALLBACK_ON_FAILURE = 3
/**
 * Give the route's email send this timeout, so the longest upload-first wait (80s budget, 10s
 * fallback keep, email) stays near 95 seconds, under Cloudflare's ~100 seconds before a 524.
 */
export const EMAIL_TIMEOUT = 5_000

const RETRY_DELAYS = [3_000, 10_000, 30_000]
const MAX_RETRY_AFTER = 60_000
const ATTEMPT_TIMEOUT = 10_000
/** Attach-mode lead posts wait longer: the dashboard stores every file in S3 before it replies. */
const ATTACH_ATTEMPT_TIMEOUT = 60_000
/** Upload-first: uploads and keep share this budget, counted from the first upload. */
const UPLOAD_BUDGET = 80_000
/** Uploads and their retries stop here, so keep always has the last 10 seconds. */
const UPLOAD_CUTOFF = 70_000
const FALLBACK_KEEP_TIMEOUT = 10_000
/** A failure count expires this long after the last counted failure. */
const FAILURE_WINDOW = 60 * 60_000

type Attempt = { ok: true, body?: unknown } | { ok: false, retry: boolean, status?: number, error?: string, retryAfter?: number }
type Request = { body: BodyInit, headers: Record<string, string> }
type FileInput = Pick<LeadInput, 'files' | 'caps'> & Partial<Pick<LeadInput, 'data'>>

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const fileSize = (file: LeadFile) => file.data instanceof Blob ? file.data.size : file.data.byteLength

const toBlob = (file: LeadFile) => file.data instanceof Blob ? file.data : new Blob([new Uint8Array(file.data)], { type: file.type })

/** Renames a repeated filename within one field (`scan.pdf`, `scan (2).pdf`), so it can't look like a retry. */
function uniqueNames(files: LeadFile[]): LeadFile[] {
  const seen = new Set<string>()
  return files.map((file) => {
    const dot = file.filename.lastIndexOf('.')
    const base = dot > 0 ? file.filename.slice(0, dot) : file.filename
    const ext = dot > 0 ? file.filename.slice(dot) : ''
    let name = file.filename
    for (let n = 2; seen.has(name); n++) name = `${base} (${n})${ext}`
    seen.add(name)
    return name === file.filename ? file : { ...file, filename: name }
  })
}

/** The input's files grouped by field, without empty (0 byte) files such as an unfilled file input. */
function leadFiles(input: FileInput): [string, LeadFile[]][] {
  return Object.entries(input.files ?? {})
    .map(([key, value]): [string, LeadFile[]] => [key, [value ?? []].flat().filter(f => fileSize(f) > 0)])
    .filter(([, files]) => files.length > 0)
}

const capFor = (input: FileInput, key: string) => input.caps?.[key] ?? DEFAULT_FILE_CAP

/** The last extension of a filename, lowercased; '' when it has none. */
const extensionOf = (filename: string) => {
  const dot = filename.lastIndexOf('.')
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase()
}

/** The bytes of every file in the input, across all file fields. */
export function leadFilesTotal(input: FileInput): number {
  return leadFiles(input).reduce((sum, [, files]) => sum + files.reduce((s, f) => s + fileSize(f), 0), 0)
}

/** `attach` at or under 15 MiB of files in all; `links` (upload-first, every file) over it. */
export function leadFileMode(input: FileInput): 'attach' | 'links' {
  return leadFilesTotal(input) > TOTAL_FILE_CAP ? 'links' : 'attach'
}

export interface LeadFilesBreach {
  field?: string
  /** `key`, `cap`: the site's code is wrong. `type`, `size`, `total`: the visitor's files. */
  code: 'key' | 'cap' | 'type' | 'size' | 'total'
  message: string
}

/**
 * Why the dashboard would refuse the input's files (a file key also in `data`, a cap that isn't a
 * positive whole number or is over MAX_UPLOAD, a type off the contract's list, a file over its
 * field's cap), or null when they fit. Routes call it with the whole input to refuse the visitor
 * before any email or dashboard request.
 *
 * Over 15 MiB in all is refused (`total`) unless `uploadFirst` is set: a route that sends such
 * files upload-first (prepareLeadFiles, which runs this check itself) passes it.
 */
export function checkLeadFiles(input: FileInput, { uploadFirst = false } = {}): LeadFilesBreach | null {
  for (const [key, files] of leadFiles(input)) {
    if (input.data && Object.hasOwn(input.data, key)) return { field: key, code: 'key', message: `${key} is both a file field and a data key` }
    const cap = capFor(input, key)
    if (!Number.isInteger(cap) || cap <= 0 || cap > MAX_UPLOAD) {
      return { field: key, code: 'cap', message: `The cap for ${key} must be a positive whole number of bytes, at most ${MAX_UPLOAD}` }
    }
    for (const file of files) {
      if (!FILE_EXTENSIONS.includes(extensionOf(file.filename))) return { field: key, code: 'type', message: `${file.filename} is not an allowed file type` }
      if (fileSize(file) > cap) return { field: key, code: 'size', message: `${file.filename} is over the ${cap}-byte limit for ${key}` }
    }
  }
  if (!uploadFirst && leadFileMode(input) === 'links') {
    return { code: 'total', message: `Files together are over the ${TOTAL_FILE_CAP}-byte total` }
  }
  return null
}

function buildRequest(id: string, input: LeadInput, meta: LeadMeta, token: string): Request & { timeout: number } {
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
        ...(input.filesStatus && { files_status: input.filesStatus }),
      }),
    }
  }

  // The contract requires every text part before the first file part
  const body = new FormData()
  body.append('submission_id', id)
  body.append('form', input.form)
  body.append('data', JSON.stringify(input.data))
  body.append('caps', JSON.stringify(Object.fromEntries(files.map(([key]) => [key, capFor(input, key)]))))
  const optional = {
    source_url: meta.sourceUrl,
    ip: meta.ip,
    user_agent: meta.userAgent,
    email_status: input.emailStatus,
    files_status: input.filesStatus,
  }
  for (const [name, value] of Object.entries(optional)) {
    if (value) body.append(name, value)
  }
  for (const [key, list] of files) {
    for (const file of list) body.append(key, toBlob(file), file.filename)
  }
  return { timeout: ATTACH_ATTEMPT_TIMEOUT, headers: auth, body }
}

async function attempt(endpoint: string, request: Request, timeout: number): Promise<Attempt> {
  if (timeout <= 0) return { ok: false, retry: true, error: 'Time budget spent' }
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      ...request,
      signal: AbortSignal.timeout(timeout),
    })
    if (res.ok) return { ok: true, body: await res.json().catch(() => undefined) }

    const retry = res.status === 429 || res.status >= 500
    const retryAfter = Number(res.headers.get('retry-after')) * 1000 || undefined
    return { ok: false, retry, status: res.status, retryAfter }
  }
  catch (err) {
    return { ok: false, retry: true, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Runs `run` with the retry rule. With a `deadline`, each attempt's timeout is what's left of it,
 * and a retry starts only if its wait ends before it.
 */
async function withRetries(
  run: (timeout: number) => Promise<Attempt>,
  { wait, now, timeout, deadline }: { wait: (ms: number) => Promise<void>, now: () => number, timeout?: number, deadline?: number },
): Promise<Attempt> {
  const timeoutNow = () => deadline === undefined ? timeout ?? ATTEMPT_TIMEOUT : deadline - now()
  let result = await run(timeoutNow())

  for (const delay of RETRY_DELAYS) {
    if (result.ok || !result.retry) break
    const pause = Math.max(delay, Math.min(result.retryAfter ?? 0, MAX_RETRY_AFTER))
    if (deadline !== undefined && now() + pause >= deadline) break
    await wait(pause)
    result = await run(timeoutNow())
  }
  return result
}

/** Sends one lead with retries. Resolves when stored or given up; never throws. */
export async function sendLead(options: LeadClientOptions, input: LeadInput, meta: LeadMeta): Promise<void> {
  const { url, token, log = console, wait = sleep, now = Date.now } = options
  const id = input.submissionId ?? crypto.randomUUID()

  const logFailure = (result: { status?: number, error?: string }) => log.error(`[leads] Failed to send "${input.form}" lead to the dashboard`, {
    form: input.form,
    ...result,
    ...(input.emailStatus === 'failed' && { data: input.data }),
  })

  // Files over 15 MiB never attach: they go upload-first, and this lead holds their upload objects
  const breach = checkLeadFiles(input)
  if (breach) return logFailure({ error: breach.message })

  const { timeout, ...request } = buildRequest(id, input, meta, token)
  const result = await withRetries(t => attempt(`${url}/entries`, request, t), { wait, now, timeout })

  if (result.ok) return
  logFailure({ status: result.status, error: result.error })
}

/**
 * Why an upload-first attempt failed: the dashboard refused a file as too large (413) or of a type
 * off the list (415), refused the request for another reason (any other 4xx but 429), or failed
 * (5xx, 429, a network error or a spent time budget). Only `dashboard` counts toward the fallback.
 */
export type UploadFailure = 'too_large' | 'type' | 'refused' | 'dashboard'

export interface UploadResult {
  /** Every file uploaded and kept, so every upload's link can be emailed. */
  ok: boolean
  /** The uploads that succeeded, by field, as the dashboard returned them. */
  uploads: Record<string, UploadedFile[]>
  /** Names of the files whose upload failed. */
  failed: string[]
  /** Set when `ok` is false. A 4xx in any call outranks a dashboard failure in another. */
  failure?: UploadFailure
}

const FAILURE_RANK: UploadFailure[] = ['too_large', 'type', 'refused', 'dashboard']

function failureOf(result: Attempt): UploadFailure {
  if (result.ok || result.retry) return 'dashboard'
  if (result.status === 413) return 'too_large'
  if (result.status === 415) return 'type'
  return 'refused'
}

function uploadOf(body: unknown): UploadedFile | null {
  const data = (body as { data?: Partial<UploadedFile> } | undefined)?.data
  return data && typeof data.id === 'string' && typeof data.url === 'string' ? data as UploadedFile : null
}

const keepRequest = (submissionId: string, token: string): Request => ({
  headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ submission_id: submissionId }),
})

/**
 * Upload-first, steps 1 and 2: uploads every file of the input in parallel (`POST /entries/files`),
 * then keeps them (`POST /entries/files/keep`), with the retry rule inside an 80 second budget:
 * uploads stop at 70 seconds, keep has the last 10, and each attempt's timeout is what's left.
 * Only the uploads of a successful keep may be emailed. Never throws.
 */
export async function uploadLeadFiles(
  options: LeadClientOptions,
  input: LeadInput & { submissionId: string },
  meta: LeadMeta,
): Promise<UploadResult> {
  const { url, token, log = console, wait = sleep, now = Date.now } = options
  const auth = { Authorization: `Bearer ${token}` }
  const start = now()

  const jobs = leadFiles(input).flatMap(([field, files]) => uniqueNames(files).map(file => ({ field, file })))
  const results = await Promise.all(jobs.map(async ({ field, file }) => {
    const body = new FormData()
    body.append('submission_id', input.submissionId)
    body.append('form', input.form)
    body.append('field', field)
    body.append('cap', String(capFor(input, field)))
    if (meta.sourceUrl) body.append('source_url', meta.sourceUrl)
    body.append('file', toBlob(file), file.filename)

    const upload = async (timeout: number): Promise<Attempt> => {
      const result = await attempt(`${url}/entries/files`, { headers: auth, body }, timeout)
      return result.ok && !uploadOf(result.body) ? { ok: false, retry: true, error: 'Malformed upload response' } : result
    }
    const result = await withRetries(upload, { wait, now, deadline: start + UPLOAD_CUTOFF })
    return { field, file, result }
  }))

  const uploads: Record<string, UploadedFile[]> = {}
  const failed: string[] = []
  let failure: UploadFailure | undefined
  const fail = (result: Attempt) => {
    const reason = failureOf(result)
    if (!failure || FAILURE_RANK.indexOf(reason) < FAILURE_RANK.indexOf(failure)) failure = reason
    log.error(`[leads] Failed to upload a "${input.form}" file to the dashboard`, {
      form: input.form,
      ...(!result.ok && { status: result.status, error: result.error }),
    })
  }

  for (const { field, file, result } of results) {
    const upload = result.ok ? uploadOf(result.body) : null
    if (upload) (uploads[field] ??= []).push(upload)
    else {
      failed.push(file.filename)
      fail(result)
    }
  }
  if (failed.length) return { ok: false, uploads, failed, failure }

  const keep = await withRetries(
    t => attempt(`${url}/entries/files/keep`, keepRequest(input.submissionId, token), t),
    { wait, now, deadline: start + UPLOAD_BUDGET },
  )
  if (!keep.ok) {
    fail(keep)
    return { ok: false, uploads, failed, failure }
  }
  return { ok: true, uploads, failed }
}

/** The email fallback's keep: one try, a 10 second timeout, no retries. True when it succeeded. */
export async function keepLeadFilesOnce(options: LeadClientOptions, submissionId: string): Promise<boolean> {
  const result = await attempt(`${options.url}/entries/files/keep`, keepRequest(submissionId, options.token), FALLBACK_KEEP_TIMEOUT)
  return result.ok
}

/**
 * Counts upload-first attempts that failed for a dashboard reason, by key (the visitor's IP and
 * the form). Methods may be async, so a serverless site can back it with a shared store (Redis,
 * KV): in-memory counts aren't kept between invocations, and the fallback would never fire.
 */
export interface FailureCounter {
  /** Counted failures for the key; 0 once an hour has passed since the last one. */
  get: (key: string) => number | Promise<number>
  /** Counts one more failure, restarting the hour, and returns the new count. */
  increment: (key: string) => number | Promise<number>
  clear: (key: string) => void | Promise<void>
}

/** An in-memory FailureCounter, like the rate limit: reset on restart, not shared across instances. */
export function memoryFailureCounter(now: () => number = Date.now): FailureCounter {
  const failures = new Map<string, { count: number, last: number }>()
  const get = (key: string) => {
    const entry = failures.get(key)
    return entry && entry.last > now() - FAILURE_WINDOW ? entry.count : 0
  }
  return {
    get,
    increment(key) {
      for (const [k, entry] of failures) {
        if (entry.last <= now() - FAILURE_WINDOW) failures.delete(k)
      }
      const count = get(key) + 1
      failures.set(key, { count, last: now() })
      return count
    },
    clear(key) {
      failures.delete(key)
    },
  }
}

const defaultFailures = memoryFailureCounter()

/** The counter key for a visitor and form. */
export const failureKey = (ip: string | null | undefined, form: string) => `${ip || 'unknown'}:${form}`

/** The lead input for after prepareLeadFiles: pass it to sendLead with `emailStatus`. */
export type PreparedLead = Omit<LeadInput, 'emailStatus'> & { submissionId: string }

export type PreparedFiles =
  /** Attach the files to the email; `lead` carries them as multipart. */
  | { mode: 'attach', lead: PreparedLead }
  /** Every file uploaded and kept: email each upload's `url` (uploadLinks) in place of attachments. */
  | { mode: 'links', uploads: Record<string, UploadedFile[]>, lead: PreparedLead }
  /**
   * The email fallback (third counted failure). Email the links of `uploads` (the delivered ones)
   * and a note naming each file in `undelivered`. When `undelivered` is empty, every file was
   * rescued: send the usual email and success. Otherwise tell the visitor the message was sent
   * but some files were not delivered; `lead` is then marked `files_status: 'incomplete'`.
   */
  | { mode: 'fallback', uploads: Record<string, UploadedFile[]>, undelivered: string[], lead: PreparedLead }
  /**
   * Refuse the visitor with `message`; send no email and post no lead. `too_large` (413) and
   * `type` (415) name the problem; `failed` (503) is "Submission failed, please try again";
   * `invalid` (500) means the site's code breaks the contract (a cap or a file key).
   */
  | { mode: 'error', reason: 'too_large' | 'type' | 'failed' | 'invalid', status: 413 | 415 | 500 | 503, message: string }

export interface PrepareOptions {
  /** The failure counter key, usually failureKey(visitor IP, form). */
  counterKey: string
  /** Defaults to one in-memory counter per process. */
  failures?: FailureCounter
}

const SUBMISSION_FAILED = 'Submission failed, please try again'

/** The visitor error for a checkLeadFiles breach. */
export function breachError(breach: LeadFilesBreach): Extract<PreparedFiles, { mode: 'error' }> {
  if (breach.code === 'type') return { mode: 'error', reason: 'type', status: 415, message: breach.message }
  if (breach.code === 'size' || breach.code === 'total') return { mode: 'error', reason: 'too_large', status: 413, message: breach.message }
  return { mode: 'error', reason: 'invalid', status: 500, message: breach.message }
}

const uploadError = (failure: UploadFailure | undefined): Extract<PreparedFiles, { mode: 'error' }> => {
  if (failure === 'too_large') return { mode: 'error', reason: 'too_large', status: 413, message: 'A file is too large' }
  if (failure === 'type') return { mode: 'error', reason: 'type', status: 415, message: 'A file type is not allowed' }
  return { mode: 'error', reason: 'failed', status: 503, message: SUBMISSION_FAILED }
}

/** The input's `data` with each field's upload objects in place of its files. */
const dataWithUploads = (data: LeadInput['data'], uploads: Record<string, UploadedFile[]>) => ({
  ...data,
  ...Object.fromEntries(Object.entries(uploads).filter(([, list]) => list.length > 0)),
})

/** The email's download links, each upload's `url` exactly as the dashboard returned it. */
export function uploadLinks(uploads: Record<string, UploadedFile[]>): { filename: string, url: string }[] {
  return Object.values(uploads).flat().map(({ filename, url }) => ({ filename, url }))
}

/**
 * Everything a form route does with the submission's files before its email: checks them, picks
 * attach or upload-first by their total, and for upload-first uploads and keeps them (up to 80
 * seconds) or takes the email fallback. Then the route sends its email (give it EMAIL_TIMEOUT),
 * responds, and posts `lead` with `emailStatus` in the background. Never throws.
 */
export async function prepareLeadFiles(
  options: LeadClientOptions,
  input: Omit<LeadInput, 'emailStatus' | 'filesStatus'>,
  meta: LeadMeta,
  { counterKey, failures = defaultFailures }: PrepareOptions,
): Promise<PreparedFiles> {
  const submissionId = input.submissionId ?? crypto.randomUUID()
  const breach = checkLeadFiles(input, { uploadFirst: true })
  if (breach) return breachError(breach)
  if (leadFileMode(input) === 'attach') return { mode: 'attach', lead: { ...input, submissionId } }

  const result = await uploadLeadFiles(options, { ...input, submissionId }, meta)
  // The upload-first lead is JSON: its files are the upload objects in `data`
  const lead: PreparedLead = { form: input.form, data: dataWithUploads(input.data, result.uploads), submissionId }

  if (result.ok) {
    await failures.clear(counterKey)
    return { mode: 'links', uploads: result.uploads, lead }
  }
  if (result.failure !== 'dashboard') return uploadError(result.failure)
  if (await failures.increment(counterKey) < FALLBACK_ON_FAILURE) return uploadError(result.failure)

  // Email fallback: keep once more when any upload succeeded (a failed attempt never got a
  // successful keep), email the links it confirmed and name the rest
  await failures.clear(counterKey)
  const uploaded = Object.values(result.uploads).flat()
  const kept = uploaded.length > 0 && await keepLeadFilesOnce(options, submissionId)
  const undelivered = kept ? result.failed : [...uploaded.map(u => u.filename), ...result.failed]
  return {
    mode: 'fallback',
    uploads: kept ? result.uploads : {},
    undelivered,
    // The lead claims every upload that succeeded, even when the fallback keep failed
    lead: { ...lead, ...(undelivered.length > 0 && { filesStatus: 'incomplete' as const }) },
  }
}
