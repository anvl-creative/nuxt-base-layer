import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkLeadFiles,
  FALLBACK_ON_FAILURE,
  leadFileMode,
  MAX_UPLOAD,
  memoryFailureCounter,
  prepareLeadFiles,
  sendLead,
  TOTAL_FILE_CAP,
  uploadLeadFiles,
  uploadLinks,
  type FailureCounter,
  type LeadClientOptions,
} from '../server/lib/lead-client.ts'

const file = (size: number, filename = 'part.dwg') => ({ data: new Uint8Array(size), filename })

/** A fake clock: waits resolve at once and move time forward. */
function fakeClock() {
  const clock = { t: 0 }
  return { clock, now: () => clock.t, wait: async (ms: number) => void (clock.t += ms) }
}

type Call = { path: string, at: number, init: RequestInit }

/** Replaces fetch; `reply` answers each call by its path. Restore it with `restore()`. */
function fakeFetch(now: () => number, reply: (path: string, init: RequestInit, call: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    calls.push({ path, at: now(), init })
    return reply(path, init, calls.length)
  }) as typeof fetch
  return { calls, restore: () => void (globalThis.fetch = real) }
}

const quietLog = { warn: () => {}, error: () => {} }

const uploaded = (init: RequestInit) => {
  const f = (init.body as FormData).get('file') as File
  const id = crypto.randomUUID()
  return Response.json({ data: { id, filename: f.name, type: f.type, size: f.size, url: `https://leads.example.com/download/${id}` } }, { status: 201 })
}
const kept = () => Response.json({ data: { kept: 1 } })
const status = (code: number, headers?: Record<string, string>) => new Response('', { status: code, headers })

const options = (clock: ReturnType<typeof fakeClock>): LeadClientOptions =>
  ({ url: 'https://leads.example.com', token: 'tok', now: clock.now, wait: clock.wait, log: quietLog })

const big = (filename = 'part.dwg') => ({ form: 'quote', data: { name: 'Ada' }, files: { drawing: file(TOTAL_FILE_CAP + 1, filename) }, caps: { drawing: MAX_UPLOAD } })

// ── The switch and the checks ──────────────────────────────────────────────────────────

test('the switch: exactly 15 MiB attaches, one byte over goes upload-first', () => {
  assert.equal(leadFileMode({ files: { a: file(TOTAL_FILE_CAP) } }), 'attach')
  assert.equal(leadFileMode({ files: { a: file(TOTAL_FILE_CAP + 1) } }), 'links')
  // Summed across fields, ignoring empty inputs
  assert.equal(leadFileMode({ files: { a: file(TOTAL_FILE_CAP), b: [file(1, 'b.pdf'), file(0, 'empty.pdf')] } }), 'links')
})

test('prepareLeadFiles attaches at exactly 15 MiB without a request, and uploads one byte over', async () => {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, (path, init) => path === '/entries/files' ? uploaded(init) : kept())
  try {
    const input = { form: 'quote', data: {}, files: { drawing: file(TOTAL_FILE_CAP) }, caps: { drawing: MAX_UPLOAD } }
    const attach = await prepareLeadFiles(options(clock), input, {}, { counterKey: 'k', failures: memoryFailureCounter() })
    assert.equal(attach.mode, 'attach')
    assert.equal(api.calls.length, 0)

    const links = await prepareLeadFiles(options(clock), big(), {}, { counterKey: 'k', failures: memoryFailureCounter() })
    assert.equal(links.mode, 'links')
    assert.deepEqual(api.calls.map(c => c.path), ['/entries/files', '/entries/files/keep'])
  }
  finally { api.restore() }
})

test('checkLeadFiles refuses each breach of plan section 2 before any request', () => {
  const caps = { file: MAX_UPLOAD }
  assert.equal(checkLeadFiles({ files: { file: file(MAX_UPLOAD) }, caps }, { uploadFirst: true }), null)
  assert.equal(checkLeadFiles({ files: { file: file(MAX_UPLOAD + 1) }, caps }, { uploadFirst: true })?.code, 'size')
  assert.equal(checkLeadFiles({ files: { file: file(10, 'plan.pdf.exe') }, caps })?.code, 'type', 'last extension only')
  assert.equal(checkLeadFiles({ files: { file: file(10, 'README') }, caps })?.code, 'type', 'no extension')
  assert.equal(checkLeadFiles({ files: { file: file(10, 'PLAN.PDF') }, caps }), null, 'case-insensitive')
  assert.equal(checkLeadFiles({ files: { file: file(10) }, caps: { file: MAX_UPLOAD + 1 } })?.code, 'cap', 'over the 95 MiB ceiling')
  assert.equal(checkLeadFiles({ files: { file: file(10) }, caps: { file: 1.5 } })?.code, 'cap')
  assert.equal(checkLeadFiles({ files: { file: file(10) }, caps: { file: 0 } })?.code, 'cap')
  assert.equal(checkLeadFiles({ data: { file: 'x' }, files: { file: file(10) }, caps })?.code, 'key')
  // An empty file input is left out, whatever its name
  assert.equal(checkLeadFiles({ files: { file: file(0, 'x.exe') }, caps }), null)
})

test('checkLeadFiles still refuses over 15 MiB unless the route goes upload-first', () => {
  const input = { files: { file: [file(TOTAL_FILE_CAP), file(1, 'b.dwg')] }, caps: { file: MAX_UPLOAD } }
  assert.equal(checkLeadFiles(input)?.code, 'total')
  assert.equal(checkLeadFiles(input, { uploadFirst: true }), null)
})

test('prepareLeadFiles turns a check breach into the visitor error, with no request', async () => {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, () => status(500))
  try {
    const prep = (input: Parameters<typeof prepareLeadFiles>[1]) =>
      prepareLeadFiles(options(clock), input, {}, { counterKey: 'k', failures: memoryFailureCounter() })
    assert.deepEqual(
      [await prep(big('virus.exe')), await prep({ ...big(), caps: { drawing: 10 } }), await prep({ ...big(), data: { drawing: 1 } })]
        .map(r => r.mode === 'error' && [r.reason, r.status]),
      [['type', 415], ['too_large', 413], ['invalid', 500]],
    )
    assert.equal(api.calls.length, 0)
  }
  finally { api.restore() }
})

// ── Uploads and keep ───────────────────────────────────────────────────────────────────

test('uploadLeadFiles uploads in parallel with one submission_id, renames repeats, then keeps', async () => {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, (path, init) => path === '/entries/files' ? uploaded(init) : kept())
  try {
    const submissionId = '11111111-1111-4111-8111-111111111111'
    const result = await uploadLeadFiles(
      options(clock),
      { form: 'contact', data: {}, submissionId, files: { file: [file(10, 'scan.pdf'), file(20, 'scan.pdf'), file(0, 'empty.pdf')] }, caps: { file: MAX_UPLOAD } },
      { sourceUrl: 'https://example.com/contact' },
    )
    assert.equal(result.ok, true)
    assert.deepEqual(result.uploads.file!.map(u => u.filename), ['scan.pdf', 'scan (2).pdf'])

    const uploads = api.calls.filter(c => c.path === '/entries/files')
    assert.equal(uploads.length, 2, 'the empty file is never uploaded')
    assert.deepEqual(uploads.map(c => c.at), [0, 0], 'in parallel')
    for (const { init } of uploads) {
      const body = init.body as FormData
      assert.equal(body.get('submission_id'), submissionId)
      assert.equal(body.get('form'), 'contact')
      assert.equal(body.get('field'), 'file')
      assert.equal(body.get('cap'), String(MAX_UPLOAD))
      assert.equal(body.get('source_url'), 'https://example.com/contact')
      assert.equal([...body.keys()].at(-1), 'file', 'text parts before the one file part')
    }
    const keep = api.calls.at(-1)!
    assert.equal(keep.path, '/entries/files/keep')
    assert.deepEqual(JSON.parse(keep.init.body as string), { submission_id: submissionId })
  }
  finally { api.restore() }
})

/** One upload-first run of a single file; `took(path)` is how long each request takes. */
async function run(reply: (path: string, init: RequestInit) => Response, took: (path: string) => number = () => 0) {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, async (path, init) => {
    clock.clock.t += took(path)
    return reply(path, init)
  })
  try {
    const result = await uploadLeadFiles(options(clock), { ...big(), submissionId: crypto.randomUUID() }, {})
    return { result, calls: api.calls }
  }
  finally { api.restore() }
}

test('uploads retry on 5xx, 429 and network errors', async () => {
  for (const fail of [() => status(503), () => status(429), () => { throw new TypeError('fetch failed') }]) {
    let n = 0
    const { result, calls } = await run((path, init) => path === '/entries/files' ? (++n < 3 ? fail() : uploaded(init)) : kept())
    assert.equal(result.ok, true)
    assert.deepEqual(calls.map(c => [c.path, c.at / 1000]), [['/entries/files', 0], ['/entries/files', 3], ['/entries/files', 13], ['/entries/files/keep', 13]])
  }
})

test('a 413, 415 or other 4xx is never retried and outranks a dashboard failure', async () => {
  for (const [code, failure] of [[413, 'too_large'], [415, 'type'], [401, 'refused'], [400, 'refused'], [418, 'refused']] as const) {
    const { result, calls } = await run(() => status(code))
    assert.equal(calls.length, 1, `${code} is not retried`)
    assert.equal(result.failure, failure)
  }
})

test('uploads stop at 70 seconds: no retry whose wait would pass it', async () => {
  // Each attempt takes 20s: attempts at 0s, 23s and 53s; the 30s wait from 73s would pass 70s
  const { result, calls } = await run(() => status(503), () => 20_000)
  assert.deepEqual(calls.map(c => c.at / 1000), [0, 23, 53])
  assert.equal(result.failure, 'dashboard')
  assert.equal(calls.some(c => c.path.endsWith('/keep')), false, 'no keep after a failed upload')
})

test('keep retries in the last 10 seconds of the 80 second budget', async () => {
  // The upload ends at 65s; keep tries at 65s, 68s and 78s, then the 30s wait would pass 80s
  const { result, calls } = await run(
    (path, init) => path === '/entries/files' ? uploaded(init) : status(502),
    path => path === '/entries/files' ? 65_000 : 0,
  )
  assert.deepEqual(calls.filter(c => c.path.endsWith('/keep')).map(c => c.at / 1000), [65, 68, 78])
  assert.equal(result.failure, 'dashboard')
})

test('a 429 waits for Retry-After when it is longer than the retry delay', async () => {
  const { calls } = await run(() => status(429, { 'retry-after': '20' }))
  assert.deepEqual(calls.map(c => c.at / 1000), [0, 20, 40])
})

// ── The failure counter and the email fallback ─────────────────────────────────────────

/** Runs prepareLeadFiles for `attempts` submissions of two files with one counter and clock. */
async function attempts(reply: (path: string, init: RequestInit, call: number) => Response, count: number, failures?: FailureCounter) {
  const clock = fakeClock()
  failures ??= memoryFailureCounter(clock.now)
  const api = fakeFetch(clock.now, reply)
  const results = []
  try {
    for (let i = 0; i < count; i++) {
      const input = { form: 'quote', data: { name: 'Ada' }, files: { drawing: [file(TOTAL_FILE_CAP, 'a.dwg'), file(10, 'b.pdf')] }, caps: { drawing: MAX_UPLOAD } }
      results.push(await prepareLeadFiles(options(clock), input, {}, { counterKey: '1.2.3.4:quote', failures }))
    }
    return { results, calls: api.calls, failures }
  }
  finally { api.restore() }
}

test('attempts 1 and 2 fail, the third dashboard failure takes the fallback; no keep when nothing uploaded', async () => {
  const { results, calls } = await attempts(() => status(503), FALLBACK_ON_FAILURE)
  assert.deepEqual(results.map(r => r.mode), ['error', 'error', 'fallback'])
  assert.equal(results[0]!.mode === 'error' && results[0]!.message, 'Submission failed, please try again')
  assert.equal(calls.some(c => c.path.endsWith('/keep')), false)

  const fallback = results[2]!
  assert.ok(fallback.mode === 'fallback')
  assert.deepEqual(fallback.uploads, {})
  assert.deepEqual(fallback.undelivered.sort(), ['a.dwg', 'b.pdf'])
  assert.equal(fallback.lead.filesStatus, 'incomplete')
  assert.equal('drawing' in fallback.lead.data, false, 'no upload objects when none succeeded')
})

test('keep failing counts too; the fallback keep runs once and, rescuing every upload, leaves no marker', async () => {
  const failures = memoryFailureCounter()
  const first = await attempts((path, init) => path === '/entries/files' ? uploaded(init) : status(503), 2, failures)
  assert.deepEqual(first.results.map(r => r.mode), ['error', 'error'])
  assert.equal(first.calls.filter(c => c.path.endsWith('/keep')).length, 8, 'keep retried 3 times in each attempt')

  // The third attempt's keep fails 4 times; the fallback's single keep succeeds
  let keeps = 0
  const third = await attempts((path, init) => path === '/entries/files' ? uploaded(init) : ++keeps <= 4 ? status(503) : kept(), 1, failures)
  assert.equal(keeps, 5)
  const fallback = third.results[0]!
  assert.ok(fallback.mode === 'fallback')
  assert.deepEqual(fallback.undelivered, [])
  assert.equal(uploadLinks(fallback.uploads).length, 2)
  assert.equal(fallback.lead.filesStatus, undefined)
  assert.equal(await failures.get('1.2.3.4:quote'), 0, 'cleared once the fallback is taken')
})

/** A counter already at `count` for the test key. */
function memoryFailureCounterAt(count: number) {
  const failures = memoryFailureCounter()
  for (let i = 0; i < count; i++) failures.increment('1.2.3.4:quote')
  return failures
}

test('fallback keep failing: no links, every file undelivered, the lead still claims the uploads', async () => {
  const { results, calls } = await attempts((path, init, n) => path === '/entries/files' ? uploaded(init) : status(n % 2 ? 502 : 503), 1, memoryFailureCounterAt(2))
  const fallback = results[0]!
  assert.ok(fallback.mode === 'fallback')
  assert.deepEqual(fallback.uploads, {})
  assert.deepEqual(fallback.undelivered.sort(), ['a.dwg', 'b.pdf'])
  assert.equal(fallback.lead.filesStatus, 'incomplete')
  assert.equal((fallback.lead.data.drawing as unknown[]).length, 2)
  assert.equal(calls.filter(c => c.path.endsWith('/keep')).length, 5)
})

test('fallback with one upload failed: its link goes, the other is named, the lead is marked', async () => {
  const { results } = await attempts(
    (path, init) => path === '/entries/files' ? (((init.body as FormData).get('file') as File).name === 'b.pdf' ? status(503) : uploaded(init)) : kept(),
    1,
    memoryFailureCounterAt(2),
  )
  const fallback = results[0]!
  assert.ok(fallback.mode === 'fallback')
  assert.deepEqual(uploadLinks(fallback.uploads).map(l => l.filename), ['a.dwg'])
  assert.deepEqual(fallback.undelivered, ['b.pdf'])
  assert.equal(fallback.lead.filesStatus, 'incomplete')
})

test('the counter counts only dashboard failures; 4xx and mixed 4xx + 5xx attempts are not counted', async () => {
  const failures = memoryFailureCounter()
  const key = '1.2.3.4:quote'
  await attempts(() => status(413), 3, failures)
  assert.equal(await failures.get(key), 0)
  await attempts(() => status(400), 1, failures)
  assert.equal(await failures.get(key), 0)
  // One file gets 415, the other 503 throughout
  const mixed = await attempts((_, init) => ((init.body as FormData).get('file') as File).name === 'b.pdf' ? status(415) : status(503), 3, failures)
  assert.deepEqual(mixed.results.map(r => r.mode === 'error' && r.reason), ['type', 'type', 'type'])
  assert.equal(await failures.get(key), 0)
  await attempts(() => status(503), 2, failures)
  assert.equal(await failures.get(key), 2)
})

test('success clears the counter', async () => {
  const failures = memoryFailureCounterAt(2)
  const ok = await attempts((path, init) => path === '/entries/files' ? uploaded(init) : kept(), 1, failures)
  assert.equal(ok.results[0]!.mode, 'links')
  assert.equal(await failures.get('1.2.3.4:quote'), 0)
  const next = await attempts(() => status(503), 1, failures)
  assert.equal(next.results[0]!.mode, 'error')
})

test('the counter expires an hour after the last counted failure', () => {
  const clock = fakeClock()
  const failures = memoryFailureCounter(clock.now)
  failures.increment('k')
  clock.clock.t += 59 * 60_000
  assert.equal(failures.increment('k'), 2, 'each failure restarts the hour')
  clock.clock.t += 59 * 60_000
  assert.equal(failures.get('k'), 2)
  clock.clock.t += 60_000
  assert.equal(failures.get('k'), 0)
})

// ── The lead post ──────────────────────────────────────────────────────────────────────

test('the lead post carries the upload objects in data and the same submission_id', async () => {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, (path, init) => path === '/entries/files' ? uploaded(init) : path.endsWith('/keep') ? kept() : status(201))
  try {
    const prepared = await prepareLeadFiles(options(clock), big(), {}, { counterKey: 'k', failures: memoryFailureCounter() })
    assert.ok(prepared.mode === 'links')
    await sendLead(options(clock), { ...prepared.lead, emailStatus: 'sent' }, { ip: '1.2.3.4' })

    const upload = api.calls[0]!
    const lead = api.calls.at(-1)!
    assert.equal(lead.path, '/entries')
    assert.equal((lead.init.headers as Record<string, string>)['Content-Type'], 'application/json')
    const body = JSON.parse(lead.init.body as string)
    assert.equal(body.submission_id, (upload.init.body as FormData).get('submission_id'))
    assert.deepEqual(body.data, { name: 'Ada', drawing: prepared.uploads.drawing })
    assert.equal(body.email_status, 'sent')
    assert.equal('files_status' in body, false)
  }
  finally { api.restore() }
})

test('sendLead uses the given submission_id and sends files_status only when set', async () => {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, () => status(201))
  try {
    await sendLead(options(clock), { form: 'contact', data: {}, submissionId: 's-1', emailStatus: 'sent' }, {})
    await sendLead(options(clock), { form: 'contact', data: {}, submissionId: 's-2', emailStatus: 'sent', filesStatus: 'incomplete' }, {})
    await sendLead(options(clock), { form: 'contact', data: {}, files: { f: file(10, 'a.pdf') }, filesStatus: 'incomplete' }, {})
    const [plain, marked, multipart] = api.calls
    assert.equal(JSON.parse(plain!.init.body as string).submission_id, 's-1')
    assert.equal('files_status' in JSON.parse(plain!.init.body as string), false)
    assert.equal(JSON.parse(marked!.init.body as string).files_status, 'incomplete')
    assert.equal((multipart!.init.body as FormData).get('files_status'), 'incomplete')
    assert.match((multipart!.init.body as FormData).get('submission_id') as string, /^[0-9a-f-]{36}$/)
  }
  finally { api.restore() }
})

test('attach mode is unchanged: one multipart lead post, retried in the background, never over 15 MiB', async () => {
  const clock = fakeClock()
  const api = fakeFetch(clock.now, (_, __, n) => n < 3 ? status(503) : status(201))
  try {
    await sendLead(options(clock), { form: 'quote', data: {}, files: { f: [file(10, 'scan.pdf'), file(10, 'scan.pdf')] } }, {})
    assert.deepEqual(api.calls.map(c => c.at / 1000), [0, 3, 13])
    const body = api.calls[0]!.init.body as FormData
    assert.deepEqual([...body.keys()], ['submission_id', 'form', 'data', 'caps', 'f', 'f'])
    assert.deepEqual((body.getAll('f') as File[]).map(f => f.name), ['scan.pdf', 'scan.pdf'], 'attach mode renames nothing')
    assert.equal(new Set(api.calls.map(c => (c.init.body as FormData).get('submission_id'))).size, 1)

    const errors: unknown[] = []
    await sendLead({ ...options(clock), log: { warn: () => {}, error: m => void errors.push(m) } }, big(), {})
    assert.equal(api.calls.length, 3, 'no request for files over the total')
    assert.equal(errors.length, 1)
  }
  finally { api.restore() }
})

test('each upload and keep attempt times out at what is left of the budget; the fallback keep at 10s', async () => {
  const timeouts: number[] = []
  const real = AbortSignal.timeout
  AbortSignal.timeout = (ms: number) => (timeouts.push(ms), real.call(AbortSignal, ms))
  try {
    // Upload: 503 at 0s, ok at 3s after taking 20s; keep fails at 23s, 26s, 36s and 66s
    let n = 0
    await run((path, init) => path === '/entries/files' ? (++n === 1 ? status(503) : uploaded(init)) : status(503), path => path === '/entries/files' && n >= 1 ? 20_000 : 0)
    assert.deepEqual(timeouts.map(t => t / 1000), [70, 67, 57, 54, 44, 14])

    timeouts.length = 0
    await attempts((path, init) => path === '/entries/files' ? uploaded(init) : status(503), 1, memoryFailureCounterAt(2))
    assert.equal(timeouts.at(-1), 10_000)
  }
  finally { AbortSignal.timeout = real }
})
