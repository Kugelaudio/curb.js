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
