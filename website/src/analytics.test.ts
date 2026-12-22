import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ANALYTICS_HOST, ANALYTICS_KEY, CONSENT_KEY, attributedHref, copiedEvent, forgetIdentity, outboundLink, pageOf, readConsent } from './analytics'

describe('consent', () => {
  it('is the stored choice, else declined under Global Privacy Control, else not made', () => {
    expect(readConsent('accepted', true)).toBe('accepted')
    expect(readConsent('declined', false)).toBe('declined')
    expect(readConsent(null, true)).toBe('declined')
    expect(readConsent(null, false)).toBeNull()
    expect(readConsent('maybe', false)).toBeNull()
  })
})

/** A Storage that keeps entries in a Map, as the browser's does. */
function memoryStorage(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries))
  return {
    map,
    get length() {
      return map.size
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (name: string) => void map.delete(name),
  }
}

/** A document whose `cookie` behaves like the browser's: reading lists them, writing `Max-Age=0` removes one. */
function cookieJar(names: string[]) {
  const jar = new Set(names)
  const writes: string[] = []
  return {
    jar,
    writes,
    get cookie() {
      return [...jar].map((name) => `${name}=1`).join('; ')
    },
    set cookie(value: string) {
      writes.push(value)
      if (/Max-Age=0/.test(value)) jar.delete(value.split('=')[0]!)
    },
  }
}

describe('forgetting the identity', () => {
  const stored = `ph_${ANALYTICS_KEY}_posthog`

  it('removes what PostHog stored for the site from cookies, localStorage and sessionStorage, and nothing else', () => {
    const local = memoryStorage({ [stored]: '{"distinct_id":"a"}', [CONSENT_KEY]: 'declined', theme: 'dark' })
    const session = memoryStorage({ [`ph_${ANALYTICS_KEY}_window_id`]: '"w"', [`ph_${ANALYTICS_KEY}_primary_window_exists`]: 'true', other: '1' })
    const cookies = cookieJar([stored, 'unrelated'])
    forgetIdentity({ local, session, cookies, hostname: 'curbjs.com' })
    expect([...local.map.keys()]).toEqual([CONSENT_KEY, 'theme'])
    expect([...session.map.keys()]).toEqual(['other'])
    expect([...cookies.jar]).toEqual(['unrelated'])
    expect(cookies.writes.every((write) => write.startsWith(`${stored}=;`) && write.includes('Max-Age=0'))).toBe(true)
  })

  it('works before the client ever loaded or when it failed to: it needs only the stores', () => {
    // Declining before load: an identity from an earlier Allow on a previous page is still there.
    const local = memoryStorage({ [stored]: '{"distinct_id":"a"}' })
    const cookies = cookieJar([stored])
    forgetIdentity({ local, cookies, hostname: 'curbjs.com' })
    expect(local.map.size).toBe(0)
    expect(cookies.jar.size).toBe(0)
  })

  it('on www also expires the cookie set for the parent domain, which is a different cookie', () => {
    // A jar that keys cookies by name and domain, as the browser does: expiring one leaves the other.
    const jar = new Set([`${stored}|host`, `${stored}|.curbjs.com`])
    const cookies = {
      get cookie() {
        return [...jar].map((entry) => `${entry.split('|')[0]}=1`).join('; ')
      },
      set cookie(value: string) {
        if (!/Max-Age=0/.test(value)) return
        const domain = /domain=([^;]+)/.exec(value)?.[1]?.trim()
        jar.delete(`${value.split('=')[0]}|${domain ?? 'host'}`)
      },
    }
    forgetIdentity({ cookies, hostname: 'www.curbjs.com' })
    expect(jar.size).toBe(0)
  })

  it('stays silent when storage or cookies are off', () => {
    const throwing = {
      get length(): number {
        throw new Error('SecurityError')
      },
      key: () => null,
      removeItem: () => undefined,
    }
    const cookies = {
      get cookie(): string {
        throw new Error('SecurityError')
      },
      set cookie(_value: string) {},
    }
    expect(() => forgetIdentity({ local: throwing, session: throwing, cookies, hostname: 'curbjs.com' })).not.toThrow()
  })
})

describe('outbound links', () => {
  const origin = 'https://curbjs.com'

  it('counts an http or https link to another origin', () => {
    expect(outboundLink('https://github.com/x/y', origin)).toEqual({ destination_host: 'github.com', destination_path: '/x/y', company_site: 'false' })
    expect(outboundLink('http://example.org/', origin)).toEqual({ destination_host: 'example.org', destination_path: '/', company_site: 'false' })
    expect(outboundLink('https://app.elbic.com/?utm_source=curbjs.com', origin)?.company_site).toBe('true')
  })

  it('sends nothing for the site itself, mail, phone or any other scheme', () => {
    expect(outboundLink('https://curbjs.com/docs/', origin)).toBeUndefined()
    expect(outboundLink('mailto:someone@example.com?subject=Hi', origin)).toBeUndefined()
    expect(outboundLink('tel:+491234', origin)).toBeUndefined()
    expect(outboundLink('javascript:void(0)', origin)).toBeUndefined()
    expect(outboundLink('not a url', origin)).toBeUndefined()
  })
})

describe('pages', () => {
  it('tells the landing page, guide pages and the rest apart', () => {
    expect(pageOf('/')).toEqual({ page_kind: 'landing' })
    expect(pageOf('/docs/')).toEqual({ page_kind: 'docs', docs_page: 'index' })
    expect(pageOf('/docs/installation/')).toEqual({ page_kind: 'docs', docs_page: 'installation' })
    expect(pageOf('/docs/providers/kugelaudio/')).toEqual({ page_kind: 'docs', docs_page: 'providers/kugelaudio' })
    expect(pageOf('/404.html')).toEqual({ page_kind: 'other' })
    expect(pageOf('/documents/')).toEqual({ page_kind: 'other' })
  })
})

describe('copied', () => {
  it('names a shell block that runs the installer or the CLI, with that line only', () => {
    expect(copiedEvent('code', 'npm create curb.js .', 'bash')).toEqual({
      event: 'cli_command_copied',
      properties: { command: 'npm create curb.js .', cli_command: 'create', language: 'bash' },
    })
    expect(copiedEvent('code', 'cd my-agent\n$ npx curb dev --port 4001', 'sh').properties).toMatchObject({
      command: 'npx curb dev --port 4001',
      cli_command: 'dev',
    })
    expect(copiedEvent('code', 'curb login --device', '').properties.cli_command).toBe('login')
    expect(copiedEvent('code', 'npx curb check', 'text').properties.cli_command).toBe('check')
    expect(copiedEvent('code', 'npm create curb my-agent', 'bash').properties.cli_command).toBe('create')
  })

  it('counts other code by language and never sends its text', () => {
    expect(copiedEvent('code', 'export const secret = "npx curb dev"', 'ts')).toEqual({ event: 'code_copied', properties: { language: 'ts' } })
    expect(copiedEvent('code', 'echo hello', 'bash')).toEqual({ event: 'code_copied', properties: { language: 'bash' } })
    expect(copiedEvent('code', 'npm install curb.js', 'bash').event).toBe('code_copied')
  })

  it('names the prompt and the address buttons without their text', () => {
    expect(copiedEvent('prompt', 'a long prompt')).toEqual({ event: 'agent_prompt_copied', properties: {} })
    expect(copiedEvent('email', 'someone@example.com')).toEqual({ event: 'email_copied', properties: {} })
  })
})

describe('links to the company sites', () => {
  it('carry where the visitor came from, and keep a UTM parameter the link has', () => {
    const tagged = new URL(attributedHref('https://elbic.com', '/docs/hosting/'))
    expect(Object.fromEntries(tagged.searchParams)).toEqual({
      utm_source: 'curbjs.com',
      utm_medium: 'referral',
      utm_campaign: 'curb',
      utm_content: '/docs/hosting/',
    })
    const docs = new URL(attributedHref('https://docs.kugelaudio.com/hosted-agents/web-widget?utm_campaign=widget#start', '/'))
    expect(docs.searchParams.get('utm_campaign')).toBe('widget')
    expect(docs.hash).toBe('#start')
  })

  it('leaves every other link alone', () => {
    for (const href of ['https://github.com/Kugelaudio/curb.js', 'https://notelbic.com/', 'http://elbic.com/', '/docs/', 'mailto:a@b.c']) {
      expect(attributedHref(href, '/')).toBe(href)
    }
  })
})

describe('the page shell', () => {
  const base = readFileSync(new URL('./layouts/Base.astro', import.meta.url), 'utf8')

  it('sends with the public project key only, to the host the CSP allows', () => {
    expect(ANALYTICS_KEY).toMatch(/^phc_[A-Za-z0-9]+$/)
    expect(base).toContain(`connect-src 'self' ${ANALYTICS_HOST};`)
    // PostHog is bundled: the CSP still allows scripts from this site only.
    expect(base).toContain("script-src 'self';")
  })
})
