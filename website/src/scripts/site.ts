/** Copy buttons, the theme switch, dialogs and motion. Without JavaScript the page reads the same and nothing is hidden. */

const moves = window.matchMedia('(prefers-reduced-motion: no-preference)').matches

/** Runs a callback whenever an element enters or leaves the viewport. */
function inView(element: Element, onChange: (visible: boolean) => void): void {
  new IntersectionObserver(([entry]) => onChange(entry!.isIntersecting)).observe(element)
}

/** What a copy button copied, announced as `curb:copied` on the document for `analytics.ts`. */
interface Copied {
  kind: 'code' | 'prompt' | 'email'
  language?: string
}

function copyButton(button: HTMLButtonElement, text: () => string, copied: Copied): void {
  const label = button.textContent
  button.hidden = false
  button.addEventListener('click', () => {
    const value = text()
    navigator.clipboard.writeText(value).then(
      () => {
        flash(button, 'Copied', label)
        document.dispatchEvent(new CustomEvent('curb:copied', { detail: { ...copied, text: value } }))
      },
      () => flash(button, 'Copy failed', label),
    )
  })
}

function flash(button: HTMLButtonElement, message: string, label: string): void {
  button.textContent = message
  window.setTimeout(() => (button.textContent = label), 1600)
}

for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-copy]')) {
  copyButton(button, () => button.dataset.copy ?? '', { kind: button.dataset.copyKind === 'prompt' ? 'prompt' : 'email' })
}

for (const pre of document.querySelectorAll<HTMLElement>('.prose pre')) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'copy copy-code'
  button.textContent = 'Copy'
  // The pre scrolls sideways, so the button sits beside it in a box that does not.
  const block = document.createElement('div')
  block.className = 'code-block'
  pre.replaceWith(block)
  block.append(pre, button)
  copyButton(button, () => pre.querySelector('code')?.textContent ?? '', { kind: 'code', language: pre.dataset.language ?? '' })
}

if (moves) {
  for (const diagram of document.querySelectorAll('.diagram')) {
    inView(diagram, (visible) => diagram.classList.toggle('is-live', visible))
  }
}

/** The docs' table of contents follows the reading position. */
const tocLinks = new Map(
  [...document.querySelectorAll<HTMLAnchorElement>('.docs-toc a[href^="#"]')].map((link) => [decodeURIComponent(link.hash.slice(1)), link]),
)
if (tocLinks.size > 0) {
  const reading = new IntersectionObserver(
    (entries) => {
      const current = entries.find((entry) => entry.isIntersecting)
      if (!current) return
      for (const link of tocLinks.values()) link.removeAttribute('aria-current')
      tocLinks.get(current.target.id)?.setAttribute('aria-current', 'location')
    },
    { rootMargin: '-10% 0px -75% 0px' },
  )
  for (const id of tocLinks.keys()) {
    const heading = document.getElementById(id)
    if (heading) reading.observe(heading)
  }
}

/** Light or dark: the system decides until the reader picks one, and the pick is kept from page to page. */
const toggle = document.querySelector<HTMLButtonElement>('[data-theme-toggle]')
if (toggle) {
  const system = window.matchMedia('(prefers-color-scheme: dark)')
  const current = (): 'light' | 'dark' => {
    const mode = document.documentElement.dataset.mode
    return mode === 'light' || mode === 'dark' ? mode : system.matches ? 'dark' : 'light'
  }
  const label = (): void => toggle.setAttribute('aria-label', current() === 'dark' ? 'Switch to light theme' : 'Switch to dark theme')
  toggle.hidden = false
  label()
  system.addEventListener('change', label)
  toggle.addEventListener('click', () => {
    const next = current() === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.mode = next
    try {
      window.localStorage.setItem('curb-theme', next)
    } catch {
      // Storage is off: the choice holds until the page changes.
    }
    label()
  })
}

/**
 * The hero's scene: one call, played once while it is in view. Each line stays once it has appeared,
 * and so do the knowledge and tools a moment used. Leaving the view pauses it; it never starts over.
 */
function enhanceScene(root: HTMLElement): void {
  if (!moves) return
  const exchanges = [...root.querySelectorAll<HTMLElement>('[data-exchange]')]
  const pills = [...root.querySelectorAll<HTMLElement>('[data-key]')]
  const link = root.querySelector<HTMLElement>('.scene-link')
  const uses = exchanges.map((exchange) => (exchange.dataset.uses ?? '').split(' ').filter(Boolean))
  /** How long each phase stays: the caller's line, the dot on its way, the knowledge and tools, the answer. */
  const waits = [900, 800, 700, 1500]
  const last = waits.length - 1
  let call = 0
  let phase = -1
  let timer = 0
  let visible = false

  const render = (): void => {
    exchanges.forEach((exchange, index) => {
      exchange.querySelector('.call-caller')?.classList.toggle('is-on', index < call || (index === call && phase >= 0))
      exchange.querySelector('.call-agent')?.classList.toggle('is-on', index < call || (index === call && phase >= last))
    })
    const lit = new Set(uses.slice(0, phase >= 2 ? call + 1 : call).flat())
    for (const pill of pills) pill.classList.toggle('is-on', lit.has(pill.dataset.key ?? ''))
    link?.classList.toggle('is-run', phase === 1)
  }
  const tick = (): void => {
    if (!visible) return
    if (phase >= last) {
      if (call >= exchanges.length - 1) return
      call += 1
      phase = -1
    }
    phase += 1
    render()
    timer = window.setTimeout(tick, waits[phase])
  }

  render()
  root.dataset.live = ''
  inView(root, (inside) => {
    visible = inside
    window.clearTimeout(timer)
    if (inside) timer = window.setTimeout(tick, 500)
  })
}

document.querySelectorAll<HTMLElement>('[data-scene]').forEach(enhanceScene)

/** "Ask for access" opens a dialog with the address to write to. Without JavaScript the button is a mail link. */
const access = document.querySelector<HTMLDialogElement>('[data-access]')
if (access) {
  for (const opener of document.querySelectorAll<HTMLAnchorElement>('[data-access-open]')) {
    opener.addEventListener('click', (event) => {
      event.preventDefault()
      access.showModal()
    })
  }
  access.querySelector('[data-access-close]')?.addEventListener('click', () => access.close())
  // A click on the backdrop lands on the dialog itself.
  access.addEventListener('click', (event) => {
    if (event.target === access) access.close()
  })
}
