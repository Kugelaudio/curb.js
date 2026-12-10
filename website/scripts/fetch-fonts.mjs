/**
 * Downloads the headline font, Clash Grotesk, into public/fonts/ before `npm run dev` and
 * `npm run build`. Its licence (ITF Free Font License) lets a site host the files but not pass them
 * on through a repository, so they are not in git: public/fonts/ is ignored, and every build takes
 * the official files from Fontshare. Each file is checked against a pinned SHA-256, so a file that
 * changed upstream fails here instead of reaching the site.
 *
 * `--required` (the build) exits 1 when a file cannot be had. Without it (dev) the site runs with
 * the fallback font and says so.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const FONTS = [
  {
    file: 'ClashGrotesk-Regular.woff2',
    url: 'https://cdn.fontshare.com/wf/O462VY6O6FTQCS72XVMTQHXAM4NN5CY3/TWF57ITZORMJ3MEWLQQIVO6BMXIB6FUR/MJQFMMOTEGNXDVM7HBBDTQHTVB2M7Y6G.woff2',
    sha256: '03ad7ecf7510c77f35306f852e5c4de1161e3e70b05b3848dc57b782bf055c68',
  },
  {
    file: 'ClashGrotesk-Medium.woff2',
    url: 'https://cdn.fontshare.com/wf/2SAK53YLUN7RMYJU4MYLSBV6SSSJEJZB/RXS4DPGJRKOUFZMF5X5BVUGNNKJT65XZ/DJS4RYGIUYUXJQOHY5VCZPKSTXUSHTSP.woff2',
    sha256: '5c3815cf822e939b3391a8d1580eff9376d379e16f53900d9bee517063492f31',
  },
]

const required = process.argv.includes('--required')
const directory = new URL('../public/fonts/', import.meta.url)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Three tries: one dropped connection to Fontshare should not fail a build. */
async function download(file, url, attempt = 1) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`${file}: Fontshare answered ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  } catch (error) {
    if (attempt === 3) throw new Error(`${file}: ${error.message.replace(`${file}: `, '')}`)
    await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
    return download(file, url, attempt + 1)
  }
}

async function fetchFont({ file, url, sha256: expected }) {
  const target = new URL(file, directory)
  if (existsSync(target) && sha256(readFileSync(target)) === expected) return
  const bytes = await download(file, url)
  const actual = sha256(bytes)
  if (actual !== expected) throw new Error(`${file}: SHA-256 is ${actual}, expected ${expected}. Check the new file, then update the pin in scripts/fetch-fonts.mjs`)
  writeFileSync(target, bytes)
  console.log(`fonts: downloaded ${file}`)
}

mkdirSync(directory, { recursive: true })
const failures = (await Promise.allSettled(FONTS.map(fetchFont))).filter((result) => result.status === 'rejected')
for (const failure of failures) console.error(`fonts: ${failure.reason.message}`)
if (failures.length > 0) {
  if (required) {
    console.error('fonts: the build needs Clash Grotesk. Run it again when Fontshare is reachable.')
    process.exit(1)
  }
  console.error('fonts: headlines use the fallback font until the download works.')
}
