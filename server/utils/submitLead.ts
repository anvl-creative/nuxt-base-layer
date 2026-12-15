import type { H3Event } from 'h3'
import {
  breachError,
  checkLeadFiles,
  failureKey,
  prepareLeadFiles as prepare,
  sendLead,
  type FailureCounter,
  type LeadClientOptions,
  type LeadInput,
  type LeadMeta,
  type PreparedFiles,
} from '../lib/lead-client'

// For form routes: the email send's timeout, the email's download links, the counter interface
export { EMAIL_TIMEOUT, memoryFailureCounter, uploadLinks } from '../lib/lead-client'
export type { FailureCounter, PreparedFiles, UploadedFile } from '../lib/lead-client'

let warnedUnconfigured = false

export function getVisitorIP(event: H3Event) {
  return getRequestHeader(event, 'cf-connecting-ip') || getRequestIP(event, { xForwardedFor: true }) || null
}

/** The client options, or null (one warning per process) when the leads URL or token is not set. */
function clientOptions(event: H3Event): LeadClientOptions | null {
  const { url, token } = useRuntimeConfig(event).leads

  if (!url || !token) {
    if (!warnedUnconfigured) {
      console.warn('[leads] URL or TOKEN is not set; leads are not sent to the dashboard')
      warnedUnconfigured = true
    }
    return null
  }
  return { url: url.replace(/\/+$/, ''), token }
}

const leadMeta = (event: H3Event): LeadMeta => ({
  ip: getVisitorIP(event),
  userAgent: getRequestHeader(event, 'user-agent'),
  sourceUrl: getRequestHeader(event, 'referer'),
})

/**
 * Sends one lead to the dashboard with its retries; never throws. Run it in the background
 * (`event.waitUntil(submitLead(...))`). After prepareLeadFiles, pass its `lead` with `emailStatus`.
 */
export function submitLead(event: H3Event, input: LeadInput): Promise<void> {
  const options = clientOptions(event)
  return options ? sendLead(options, input, leadMeta(event)) : Promise.resolve()
}

/**
 * The form route's step before its email when the form has files: checks them, then attaches
 * (15 MiB or less in all) or uploads and keeps them (up to 80 seconds), or takes the email
 * fallback on the visitor's third failure for a dashboard reason within an hour. The failure
 * counter is keyed by the visitor's IP and the form; pass `failures` to use a shared store.
 * Give the email send a 5 second timeout (EMAIL_TIMEOUT). Never throws. See PreparedFiles.
 */
export async function prepareLeadFiles(
  event: H3Event,
  input: Omit<LeadInput, 'emailStatus' | 'filesStatus'>,
  { failures }: { failures?: FailureCounter } = {},
): Promise<PreparedFiles> {
  const options = clientOptions(event)
  if (options) return prepare(options, input, leadMeta(event), { counterKey: failureKey(getVisitorIP(event), input.form), failures })

  // Without the dashboard, files can only attach to the email
  const submissionId = input.submissionId ?? crypto.randomUUID()
  const breach = checkLeadFiles(input)
  return breach ? breachError(breach) : { mode: 'attach', lead: { ...input, submissionId } }
}
