# Curb website

The site for **curbjs.com**: a landing page and the docs, built with Astro. The docs come from the
Curb agent guide at `packages/framework/docs/agent-guide/`, so editing a guide
page updates them. A small script adds copy buttons, the theme switch and the search; without it the page reads the same and nothing is hidden.

## Analytics

On `curbjs.com` (no other host), the site counts visits with PostHog, using the project's public
key, which can send events but never read them. Until the visitor answers the cookie question in
the bottom corner, PostHog keeps its identity in memory: nothing is stored on the device and each
page counts on its own. "Allow" keeps one first-party cookie, so the pages of a visit count as one;
"No cookie", or a browser sending Global Privacy Control, keeps the memory-only counting and removes
whatever an earlier "Allow" stored, in every open tab and on every later page, and the footer's "Cookie settings" asks again. The bundle is PostHog's slim build without external scripts,
so no recorder, survey or toolbar code is ever fetched, and a blocked request changes nothing on the page.

| Event | When |
|---|---|
| `$pageview` | Once per page, when it is first visible, with `page_kind` (`landing`, `docs`, `other`) and `docs_page` |
| `landing_viewed`, `docs_viewed` | With the page view of the landing page or a guide page |
| `cli_command_copied` | A copied shell block runs `npm create curb.js` or `curb`: `command` is that line only, `cli_command` its subcommand |
| `code_copied` | Any other copied code block, with its `language` and never its text |
| `agent_prompt_copied` | A prompt button on the landing page was used |
| `outbound_link_clicked` | An `http(s)` link off the site (never `mailto:` or `tel:`), with `destination_host`, `destination_path` and `company_site` |
| `analytics_consent_set` | The cookie question answered, with `consent` |

Links to `elbic.com` and `kugelaudio.com` (and their subdomains) get `utm_source=curbjs.com`,
`utm_medium=referral`, `utm_campaign=curb` and the page as `utm_content`, unless they carry one
already. The rules are in `src/analytics.ts`, the browser side in `src/scripts/analytics.ts`.

| Path | What it holds |
|---|---|
| `src/pages/index.astro` | The landing page, the only text this site writes itself besides the prompt below. It puts together the sections in `src/components/landing/`. The site's headline (page title and footer) and description are `SITE_HEADLINE` and `SITE_DESCRIPTION` in `src/seo.ts`, which a test holds equal to the READMEs and the package descriptions |
| `src/components/landing/` | The landing page, one file per section in the order they appear, with its buttons and prompts. Every picture works without JavaScript |
| `src/styles/landing.css` | The landing page's styles, all under `.landing`. The page is light only |
| `src/agent-prompt.ts` | The prompts the landing page's buttons copy for coding agents. A test checks its URLs, commands and Node version against the repository |
| `src/guide.ts` | The one table of pages in reading order, with each page's group and description. A test fails when a guide page is missing from it |
| `src/search-index.ts`, `src/pages/search-index.json.ts`, `src/scripts/search.ts` | Docs search: an index built from the guide, and a dialog opened with `/` or Cmd+K |
| `public/sidebar.js` | Keeps the sidebar's open sections and scroll position from page to page, for the tab's session. Blocking, so it runs before the first paint |
| `public/theme.js` | Applies the reader's light or dark choice before the first paint; without a choice the page follows the system |
| `scripts/fetch-fonts.mjs`, `public/fonts/` | The headline font, Clash Grotesk. Its licence (ITF Free Font License) lets a site host the files but keeps them out of a repository, so `npm run dev` and `npm run build` download them from Fontshare and check each against a pinned SHA-256. `public/fonts/` is ignored by git |
| `src/guide-links.ts` | Rewrites `./tools.md#keys` to `/docs/tools/#keys` |
| `src/code-theme.ts` | Code colours as classes, because the CSP refuses inline styles |
| `src/pages/docs/[...page].astro` | Every guide page as HTML, plus the changelog from `CHANGELOG.md` beside `website/` |
| `src/pages/docs/[page].md.ts` | Every guide page as Markdown, at `/docs/<page>.md` |
| `src/pages/llms.txt.ts`, `llms-full.txt.ts` | The index and the whole guide for agents |
| `src/layouts/Base.astro` | The page shell, with the CSP as a meta tag because GitHub Pages sends no custom headers. The built pages carry it; the dev server does not, because Vite injects its styles inline. Its `connect-src` allows the PostHog host, and the cookie question lives here |

## Run, build, test

```bash
cd website
npm ci
npm run dev
npm test && npm run check && npm run build
```

It stays outside the npm workspaces, so it has its own lockfile.

## Deploy

`.github/workflows/pages.yml` builds this directory with Node 24 (`npm ci`, `npm run build`) and
publishes `dist/` to `curbjs.com` through GitHub Pages. The custom domain is a repository setting,
and the build has no base path, so the `*.github.io` URL shows unstyled pages.
