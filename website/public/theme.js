/* Applies the reader's chosen theme before the first paint. Without a choice, or without storage, the page follows the system. A light-only page stays light. */
;(() => {
  if ('lightOnly' in document.documentElement.dataset) return
  try {
    const mode = window.localStorage.getItem('curb-theme')
    if (mode === 'light' || mode === 'dark') document.documentElement.dataset.mode = mode
  } catch {
    // Storage is off: the page follows the system setting.
  }
})()
