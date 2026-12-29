// Motion shared by every public page. Nothing here carries information: with
// reduced motion, or without JavaScript, each figure is already in its final
// state. Hidden starting states are only set by this file, never by the CSS.
;(() => {
  // The section being read, marked in the index of the legal pages.
  const toc = document.querySelector('.toc')
  if (toc && 'IntersectionObserver' in window) {
    const links = new Map(
      [...toc.querySelectorAll('a')].map((a) => [a.getAttribute('href').slice(1), a])
    )
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          for (const [id, link] of links) {
            if (id === entry.target.id) link.setAttribute('aria-current', 'true')
            else link.removeAttribute('aria-current')
          }
        }
      },
      // A thin band near the top of the window: one section crosses it at a time.
      { rootMargin: '-20% 0px -75% 0px' }
    )
    for (const id of links.keys()) spy.observe(document.getElementById(id))
  }

  const still =
    !('IntersectionObserver' in window) || matchMedia('(prefers-reduced-motion: reduce)').matches
  if (still) return

  /**
   * Types `span` out with its caret at the insertion point. The rest of the
   * sentence stays in place, transparent, so no line moves while it is typed.
   */
  const type = (span) => {
    const caret = span.nextElementSibling
    const text = span.textContent
    const shown = document.createTextNode('')
    const rest = document.createElement('span')
    rest.style.opacity = '0'
    rest.textContent = text
    span.replaceChildren(shown, caret, rest)
    return () => {
      let i = 0
      const next = () => {
        i += 1
        shown.data = text.slice(0, i)
        rest.textContent = text.slice(i)
        if (i < text.length) {
          // People pause between words.
          setTimeout(next, text[i - 1] === ' ' ? 95 : 48)
          return
        }
        span.textContent = text
        span.after(caret)
      }
      setTimeout(next, Number(span.dataset.type) || 0)
    }
  }

  const start = new Map()
  for (const span of document.querySelectorAll('[data-type]')) start.set(span, type(span))
  for (const figure of document.querySelectorAll('[data-reveal]')) {
    ;[...figure.children].forEach((child, i) => child.style.setProperty('--i', i))
    figure.classList.add('wait')
    start.set(figure, () => figure.classList.replace('wait', 'go'))
  }

  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        seen.unobserve(entry.target)
        start.get(entry.target)()
      }
    },
    { threshold: 0.35 }
  )
  for (const target of start.keys()) seen.observe(target)
})()
