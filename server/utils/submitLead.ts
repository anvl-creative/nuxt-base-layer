import type { H3Event } from 'h3'
import { sendLead, type LeadInput } from '../lib/lead-client'

let warnedUnconfigured = false

export function getVisitorIP(event: H3Event) {
  return getRequestHeader(event, 'cf-connecting-ip') || getRequestIP(event, { xForwardedFor: true }) || null
}

export function submitLead(event: H3Event, input: LeadInput): Promise<void> {
  const { url, token } = useRuntimeConfig(event).leads

  if (!url || !token) {
    if (!warnedUnconfigured) {
      console.warn('[leads] URL or TOKEN is not set; leads are not sent to the dashboard')
      warnedUnconfigured = true
    }
    return Promise.resolve()
  }

  return sendLead({ url: url.replace(/\/+$/, ''), token }, input, {
    ip: getVisitorIP(event),
    userAgent: getRequestHeader(event, 'user-agent'),
    sourceUrl: getRequestHeader(event, 'referer'),
  })
}
