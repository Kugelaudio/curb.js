import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ANALYTICS_HOST, ANALYTICS_KEY, attributedHref, copiedEvent, pageOf, readConsent } from './analytics'

describe('consent', () => {
  it('is the stored choice, else declined under Global Privacy Control, else not made', () => {
    expect(readConsent('accepted', true)).toBe('accepted')
    expect(readConsent('declined', false)).toBe('declined')
    expect(readConsent(null, true)).toBe('declined')
    expect(readConsent(null, false)).toBeNull()
    expect(readConsent('maybe', false)).toBeNull()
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
