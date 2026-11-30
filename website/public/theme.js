/* Applies the reader's chosen theme before the first paint. Without a choice, or without storage, the page follows the system. */
;(() => {
  try {
    const mode = window.localStorage.getItem('curb-theme')
    if (mode === 'light' || mode === 'dark') document.documentElement.dataset.mode = mode
  } catch {
    // Storage is off: the page follows the system setting.
  }
})()

/* Marks a page whose reader accepts motion, so the hero's scene can wait for its script instead of flashing its finished state. */
;(() => {
  if (window.matchMedia('(prefers-reduced-motion: no-preference)').matches) document.documentElement.classList.add('js-motion')
})()
