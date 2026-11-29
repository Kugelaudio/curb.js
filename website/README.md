# Curb website

The site for **curbjs.com**: a landing page and the docs, built with Astro. The docs come from the
Curb agent guide at `packages/framework/docs/agent-guide/`, so editing a guide
page updates them. No cookies and no analytics. A small script adds copy buttons, the theme switch,
the search and the hero's call; without it the page reads the same and nothing is hidden.

| Path | What it holds |
|---|---|
| `src/pages/index.astro` | The landing page, the only text this site writes itself besides the prompt below. Its headline and description are `SITE_HEADLINE` and `SITE_DESCRIPTION` in `src/seo.ts`, which a test holds equal to the READMEs and the package descriptions |
| `src/components/Scene.astro` | The hero's picture: a call that plays once, beside the agent's behavior, knowledge and tools |
| `src/agent-prompt.ts` | The prompt the hero's button copies for coding agents. A test checks its URLs, commands and Node version against the repository |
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
| `src/layouts/Base.astro` | The page shell, with the CSP as a meta tag because GitHub Pages sends no custom headers. The built pages carry it; the dev server does not, because Vite injects its styles inline |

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
