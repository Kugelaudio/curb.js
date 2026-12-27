/** Copy buttons and the theme switch. Without JavaScript the page reads the same and nothing is hidden. */

/** What a copy button copied, announced as `curb:copied` on the document for `analytics.ts`. */
interface Copied {
  kind: 'code'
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

/** The home page's prompt buttons. Each one opens its prompt as a popover by itself; the clipboard, when it works, replaces that. */
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-copy-prompt]')) {
  const popover = document.getElementById(button.getAttribute('popovertarget') ?? '')
  let timer = 0
  button.addEventListener('click', (event) => {
    if (!popover || !navigator.clipboard) return
    event.preventDefault()
    const text = popover.querySelector('pre')?.textContent ?? ''
    navigator.clipboard.writeText(text).then(
      () => {
        button.classList.add('done')
        window.clearTimeout(timer)
        timer = window.setTimeout(() => button.classList.remove('done'), 2200)
        document.dispatchEvent(new CustomEvent('curb:copied', { detail: { kind: 'prompt', text } }))
      },
      () => popover.showPopover(),
    )
  })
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
if (toggle && !('lightOnly' in document.documentElement.dataset)) {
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
