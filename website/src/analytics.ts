/**
 * What the site counts, and how. Pure: `scripts/analytics.ts` runs it in the browser, the tests run it here.
 *
 * The site sends page views and a few named events to PostHog with its public project key, the
 * same kind of key every page that uses PostHog ships. Nothing is stored on the visitor's device
 * until they allow it: until then each page is counted on its own, in memory.
 */

/** The public project key: it can send events, never read them. */
export const ANALYTICS_KEY = 'phc_PEl4oIVBSGU8VKYwp8jM8uxcq7dpCNYlAhzMwraMKJz'
export const ANALYTICS_HOST = 'https://eu.i.posthog.com'
/** The only hosts that send. A local build, a preview or a copy of the site sends nothing. */
export const ANALYTICS_HOSTNAMES = ['curbjs.com', 'www.curbjs.com']

/** The visitor's choice, kept in localStorage under this key once they make one. */
export const CONSENT_KEY = 'curb-analytics-consent'
export type Consent = 'accepted' | 'declined'

/** A name PostHog stores under for this site's key: its cookie, localStorage and sessionStorage entries. */
export function isAnalyticsStorageName(name: string): boolean {
  return name.startsWith(`ph_${ANALYTICS_KEY}_`) || name.startsWith(`__ph_opt_in_out_${ANALYTICS_KEY}`)
}

/** The parts of a browser `forgetIdentity` clears; each one may be missing or throw when storage is off. */
export interface IdentityStores {
  local?: Pick<Storage, 'length' | 'key' | 'removeItem'>
  session?: Pick<Storage, 'length' | 'key' | 'removeItem'>
  cookies?: { cookie: string }
  hostname: string
}

/**
 * Removes every identity PostHog kept for this site: the cookie, the localStorage entry and the
 * sessionStorage window entries. Runs whenever the choice is not `accepted`, so declining leaves
 * nothing behind whether the client loaded, failed to load or another tab still had it.
 */
export function forgetIdentity(stores: IdentityStores): void {
  for (const storage of [stores.local, stores.session]) {
    try {
      if (!storage) continue
      const names: string[] = []
      for (let index = 0; index < storage.length; index++) {
        const name = storage.key(index)
        if (name !== null && isAnalyticsStorageName(name)) names.push(name)
      }
      for (const name of names) storage.removeItem(name)
    } catch {
      // Storage is off: there is nothing in it.
    }
  }
  try {
    if (!stores.cookies) return
    const names = stores.cookies.cookie
      .split(';')
      .map((part) => part.split('=')[0]!.trim())
      .filter(isAnalyticsStorageName)
    for (const name of names) {
      stores.cookies.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax`
      for (const domain of cookieDomains(stores.hostname)) stores.cookies.cookie = `${name}=; Max-Age=0; path=/; domain=.${domain}; SameSite=Lax`
    }
  } catch {
    // Cookies are off: there is none.
  }
}

/**
 * Every domain a cookie for `hostname` can be set on: the host and each parent with at least two
 * labels (`www.curbjs.com` and `curbjs.com`). A cookie set for `.curbjs.com` is a different cookie
 * from one set on `www.curbjs.com`, so each has to be expired by its own domain.
 */
function cookieDomains(hostname: string): string[] {
  const labels = hostname.split('.')
  const domains: string[] = []
  for (let start = 0; start <= labels.length - 2; start++) domains.push(labels.slice(start).join('.'))
  return domains
}

/** `null` until the visitor chooses. A browser sending Global Privacy Control has chosen. */
export function readConsent(stored: string | null, globalPrivacyControl: boolean): Consent | null {
  if (stored === 'accepted' || stored === 'declined') return stored
  return globalPrivacyControl ? 'declined' : null
}

export type PageKind = 'landing' | 'docs' | 'other'

/** What a path is, and for a guide page its name (`/docs/tools/` is `tools`, `/docs/` is `index`). */
export function pageOf(pathname: string): { page_kind: PageKind; docs_page?: string } {
  if (pathname === '/' || pathname === '/index.html') return { page_kind: 'landing' }
  const docs = /^\/docs(?:\/(.*?))?\/?$/.exec(pathname)
  if (docs) return { page_kind: 'docs', docs_page: docs[1] ? docs[1].replace(/\/index\.html$|\.html$/, '') : 'index' }
  return { page_kind: 'other' }
}

const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'shellscript', 'zsh', 'console', 'powershell', 'ps1', 'cmd'])
const PLAIN_LANGUAGES = new Set(['', 'text', 'plaintext', 'txt'])
const CLI_LINE = /^\s*(?:\$\s+)?(?:npm\s+create\s+curb(?:\.js)?\b|(?:npx|pnpm\s+(?:dlx|exec)|yarn|bunx)\s+curb\b|curb\s+[a-z])/

export interface CopiedEvent {
  event: 'cli_command_copied' | 'code_copied' | 'agent_prompt_copied' | 'email_copied'
  properties: Record<string, string>
}

/**
 * The event for something a copy button copied. A shell block that runs the installer or the
 * `curb` CLI is `cli_command_copied`, carrying the first such line and its subcommand. Only the
 * command line is sent, never the rest of the block.
 */
export function copiedEvent(kind: 'code' | 'prompt' | 'email', text: string, language = ''): CopiedEvent {
  if (kind === 'prompt') return { event: 'agent_prompt_copied', properties: {} }
  if (kind === 'email') return { event: 'email_copied', properties: {} }
  const lang = language.toLowerCase()
  const line = SHELL_LANGUAGES.has(lang) || PLAIN_LANGUAGES.has(lang) ? text.split('\n').find((candidate) => CLI_LINE.test(candidate)) : undefined
  if (!line) return { event: 'code_copied', properties: { language: lang || 'text' } }
  const command = line.trim().replace(/^\$\s+/, '').slice(0, 200)
  return { event: 'cli_command_copied', properties: { command, cli_command: cliCommand(command), language: lang || 'text' } }
}

/** `create` for the installer, else the word after `curb` (`dev`, `login`, ...). */
function cliCommand(command: string): string {
  if (/^npm\s+create\s/.test(command)) return 'create'
  return /\bcurb\s+([a-z][a-z-]*)/.exec(command)?.[1] ?? 'curb'
}

/**
 * What `outbound_link_clicked` sends for a click on `href`, or `undefined` when it sends nothing:
 * only an `http:` or `https:` link to another origin counts. A `mailto:`, `tel:` or other link
 * sends no event, so none of its contents leave the page.
 */
export function outboundLink(href: string, origin: string): Record<string, string> | undefined {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.origin === origin) return undefined
  return {
    destination_host: url.hostname,
    destination_path: url.pathname,
    company_site: attributedDomain(url) ? 'true' : 'false',
  }
}

/** The company's sites: links there carry where the visitor came from, so its own analytics can tell. */
const ATTRIBUTED_DOMAINS = ['elbic.com', 'kugelaudio.com']

/** The domain of a company site the URL points at, or `undefined` for any other URL. */
export function attributedDomain(url: URL): string | undefined {
  if (url.protocol !== 'https:') return undefined
  return ATTRIBUTED_DOMAINS.find((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
}

/**
 * A link to a company site with `utm_source=curbjs.com`, `utm_medium=referral`, `utm_campaign=curb`
 * and the page it was on as `utm_content`. A UTM parameter the link already has is kept, and any other
 * URL is returned unchanged.
 */
export function attributedHref(href: string, pathname: string): string {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return href
  }
  if (!attributedDomain(url)) return href
  const add: Array<[string, string]> = [
    ['utm_source', 'curbjs.com'],
    ['utm_medium', 'referral'],
    ['utm_campaign', 'curb'],
    ['utm_content', pathname],
  ]
  for (const [name, value] of add) if (!url.searchParams.has(name)) url.searchParams.set(name, value)
  return url.toString()
}
