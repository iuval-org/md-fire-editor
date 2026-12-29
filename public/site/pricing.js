// The estimate on /pricing/. Quotas and prices come from the form's data
// attributes, which tests/public-site.test.ts pins to the constants the app
// charges with.
;(() => {
  const form = document.getElementById('estimate')
  if (!form) return
  const data = form.dataset
  const total = document.getElementById('estimate-total')
  const say = document.getElementById('estimate-say')
  const DAYS = 30
  const number = (n) => n.toLocaleString('en-US')
  const storage = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`)
  const over = (used, free) => Math.max(0, used - Number(free))

  const lines = [
    ['est-writes', data.freeWrites, (n) => `${number(n)} a day`],
    ['est-agent', data.freeAgent, (n) => `${number(n)} a day`],
    ['est-storage', data.freeMb, storage],
  ].map(([id, free, format]) => {
    const input = document.getElementById(id)
    input.style.setProperty('--free', `${(Number(free) / Number(input.max)) * 100}%`)
    return { input, format, output: form.querySelector(`output[for="${id}"]`) }
  })

  /** Writes the amount, rolling only the digits that changed. */
  const roll = (text) => {
    const before = total.textContent.padStart(text.length)
    total.replaceChildren(
      ...[...text].map((char, i) => {
        const digit = document.createElement('span')
        digit.textContent = char
        if (before.at(i - text.length) !== char) digit.className = 'roll'
        return digit
      })
    )
  }

  const update = () => {
    const [writes, agent, mb] = lines.map(({ input }) => Number(input.value))
    for (const { input, output, format } of lines) output.textContent = format(Number(input.value))

    const usd =
      ((over(writes, data.freeWrites) * DAYS) / 100_000) * Number(data.priceWrites) +
      ((over(agent, data.freeAgent) * DAYS) / 100_000) * Number(data.priceAgent) +
      (over(mb, data.freeMb) / 1024) * Number(data.priceGb)

    roll(`$${usd.toFixed(2)}`)
    if (usd === 0) {
      say.textContent = 'for 30 days like this. It all fits in the free quota.'
      return
    }
    const months = Number(data.pack) / usd
    const lasts =
      months >= Number(data.expiryMonths)
        ? `lasts until it expires, ${data.expiryMonths} months later`
        : months >= 1.5
          ? `lasts about ${Math.round(months)} months`
          : months >= 1
            ? 'lasts about a month'
            : 'lasts less than a month'
    say.textContent = `for 30 days like this. A $${data.pack} pack ${lasts}.`
  }

  form.addEventListener('input', update)
  update()
})()
