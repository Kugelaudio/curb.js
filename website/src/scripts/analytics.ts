/**
 * Page views and the site's named events, sent to PostHog (see `src/analytics.ts` for what and why).
 *
 * Until the visitor allows it, PostHog keeps its identity in memory: nothing is stored on the
 * device and each page is counted on its own. Once allowed, it keeps one in a first-party cookie
 * and localStorage, so a visit from the landing page through the docs reads as one. Declining
 * keeps the memory-only counting. An ad blocker that refuses the requests changes nothing on the page.
 */
import type { PostHog } from 'posthog-js/dist/module.slim.no-external'
import {
  ANALYTICS_HOST,
  ANALYTICS_HOSTNAMES,
  ANALYTICS_KEY,
  CONSENT_KEY,
  attributedDomain,
  attributedHref,
  copiedEvent,
  pageOf,
  readConsent,
  type Consent,
} from '../analytics'

type Queued = [event: string, properties: Record<string, string>]

const queue: Queued[] = []
let client: PostHog | undefined
const page = pageOf(window.location.pathname)
const enabled = ANALYTICS_HOSTNAMES.includes(window.location.hostname)

function capture(event: string, properties: Record<string, string> = {}): void {
  if (!enabled) return
  if (client) client.capture(event, { ...page, ...properties })
  else queue.push([event, properties])
}

function storedConsent(): string | null {
  try {
    return window.localStorage.getItem(CONSENT_KEY)
  } catch {
    return null
  }
}

function storeConsent(consent: Consent): void {
  try {
    window.localStorage.setItem(CONSENT_KEY, consent)
  } catch {
    // Storage is off: the choice holds for this page.
  }
}

function gpc(): boolean {
  return (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true
}

let consent = readConsent(storedConsent(), gpc())

function persistenceFor(choice: Consent | null) {
  return choice === 'accepted' ? ('localStorage+cookie' as const) : ('memory' as const)
}

async function start(): Promise<void> {
  // The slim build without external scripts: no recorder, surveys or toolbar is ever fetched.
  const { default: posthog } = await import('posthog-js/dist/module.slim.no-external')
  posthog.init(ANALYTICS_KEY, {
    api_host: ANALYTICS_HOST,
    persistence: persistenceFor(consent),
    // The cookie stays on curbjs.com.
    cross_subdomain_cookie: false,
    person_profiles: 'identified_only',
    // One page view per page, sent below after the page's own properties are set.
    capture_pageview: false,
    capture_pageleave: false,
    autocapture: false,
    disable_session_recording: true,
    disable_surveys: true,
    capture_performance: false,
    capture_exceptions: false,
    capture_dead_clicks: false,
    advanced_disable_flags: true,
    disable_web_experiments: true,
    disable_external_dependency_loading: true,
    save_referrer: true,
  })
  posthog.register({ site: 'curbjs.com' })
  client = posthog
  for (const [event, properties] of queue.splice(0)) capture(event, properties)
}

/** The page view once, when the page is first seen: a prerendered or background tab counts when it is opened. */
function pageview(): void {
  const send = (): void => {
    capture('$pageview', { title: document.title })
    if (page.page_kind === 'docs') capture('docs_viewed')
    if (page.page_kind === 'landing') capture('landing_viewed')
  }
  if (document.visibilityState === 'visible') return send()
  const onVisible = (): void => {
    if (document.visibilityState !== 'visible') return
    document.removeEventListener('visibilitychange', onVisible)
    send()
  }
  document.addEventListener('visibilitychange', onVisible)
}

function choose(choice: Consent): void {
  consent = choice
  storeConsent(choice)
  notice?.setAttribute('hidden', '')
  // Memory to cookie keeps the visitor's current identity; cookie to memory drops what was stored.
  client?.set_config({ persistence: persistenceFor(choice) })
  capture('analytics_consent_set', { consent: choice })
}

const notice = document.querySelector<HTMLElement>('[data-consent]')
if (notice) {
  notice.querySelector('[data-consent-accept]')?.addEventListener('click', () => choose('accepted'))
  notice.querySelector('[data-consent-decline]')?.addEventListener('click', () => choose('declined'))
  if (consent === null) notice.hidden = false
}
for (const opener of document.querySelectorAll<HTMLButtonElement>('[data-consent-open]')) {
  opener.hidden = false
  opener.addEventListener('click', () => notice?.removeAttribute('hidden'))
}

/** Links to the company's sites say where the visitor came from. Runs with analytics off too: it stores nothing. */
for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href^="https://"]')) {
  link.href = attributedHref(link.href, window.location.pathname)
}

document.addEventListener('click', (event) => {
  const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
  if (!link) return
  if (link.matches('[data-access-open]')) return capture('hosting_access_opened')
  let url: URL
  try {
    url = new URL(link.href)
  } catch {
    return
  }
  if (url.origin === window.location.origin) return
  capture('outbound_link_clicked', {
    destination_host: url.hostname,
    destination_path: url.pathname,
    company_site: attributedDomain(url) ? 'true' : 'false',
  })
})

document.addEventListener('curb:copied', (event) => {
  const { kind, text, language } = (event as CustomEvent<{ kind: 'code' | 'prompt' | 'email'; text: string; language?: string }>).detail
  const copied = copiedEvent(kind, text, language)
  capture(copied.event, copied.properties)
})

if (enabled) {
  pageview()
  start().catch(() => {
    // Blocked or offline: the page works the same without it.
    queue.length = 0
  })
}
