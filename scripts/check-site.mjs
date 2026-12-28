// Production probe for the public domains: reachability, TLS validity, and the
// security headers that only exist if the Hosting config actually deployed.
//
// Used by `.github/workflows/uptime.yml` on a schedule. Fails loudly (exit 1)
// so the scheduled run turns red and GitHub notifies the repo owner — that is
// the alerting channel, there is no third-party monitor.
import { request } from 'node:https'
import { connect } from 'node:tls'

const HOSTS = (process.env.CHECK_HOSTS ?? 'firemd.app,www.firemd.app').split(',')
const MIN_CERT_DAYS = Number(process.env.MIN_CERT_DAYS ?? 21)
const CANONICAL_HOST = process.env.CANONICAL_HOST ?? 'firemd.app'
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 15000)

let pass = 0
let fail = 0

function check(ok, label, detail = '') {
  if (ok) pass += 1
  else fail += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`)
}

/** Reads the certificate the edge actually serves for `host`. */
function peekCertificate(host) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: 443, servername: host }, () => {
      const cert = socket.getPeerCertificate()
      const authorized = socket.authorized
      const authorizationError = socket.authorizationError
      socket.end()
      if (!cert || !cert.valid_to) {
        reject(new Error(`${host}: no certificate presented`))
        return
      }
      resolve({ cert, authorized, authorizationError })
    })
    socket.setTimeout(TIMEOUT_MS, () => {
      socket.destroy()
      reject(new Error(`${host}: TLS handshake timed out`))
    })
    socket.on('error', reject)
  })
}

/** Fetches `path` and returns status, headers, and body. Follows the edge's 301. */
function getPath(host, path = '/') {
  return new Promise((resolve, reject) => {
    const req = request(
      { host, path, method: 'GET', headers: { 'user-agent': 'firemd-uptime' } },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        )
      }
    )
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`${host}: request timed out`)))
    req.on('error', reject)
    req.end()
  })
}

async function probeHost(host) {
  const { cert, authorized, authorizationError } = await peekCertificate(host)
  const days = (Date.parse(cert.valid_to) - Date.now()) / 86_400_000
  const sans = (cert.subjectaltname ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^DNS:/, ''))

  check(authorized, `${host} chain valid`, String(authorizationError ?? 'ok'))
  check(sans.includes(host), `${host} cert covers host`, `SAN ${sans.join(' ')}`)
  check(
    days >= MIN_CERT_DAYS,
    `${host} cert has ≥${MIN_CERT_DAYS} days`,
    `${days.toFixed(1)} days (expires ${cert.valid_to})`
  )

  const res = await getPath(host, '/')
  check(res.status === 200, `${host} GET / == 200`, String(res.status))
  check(res.body.includes('FireMD'), `${host} serves the app`, `${res.body.length} bytes`)
  check(
    Boolean(res.headers['strict-transport-security']),
    `${host} HSTS header`,
    res.headers['strict-transport-security'] ?? 'missing'
  )
  check(
    Boolean(res.headers['content-security-policy']),
    `${host} CSP header`,
    (res.headers['content-security-policy'] ?? 'missing').slice(0, 60)
  )
  check(res.headers['x-frame-options'] === 'DENY', `${host} X-Frame-Options DENY`)
  check(
    res.body.includes(`rel="canonical" href="https://${CANONICAL_HOST}/"`),
    `${host} canonical points at ${CANONICAL_HOST}`
  )
  // `/` is the app: the first frame is the editor. The readable explanation
  // lives at `/info/` for crawlers and previews, and the app document carries a
  // `<noscript>` copy of it, so a fetch without JavaScript still learns what
  // FireMD is (that is what the OAuth review reads).
  check(
    res.body.includes('id="root"') && res.body.includes('/assets/'),
    `${host} / serves the app`,
    `${res.body.length} bytes`
  )
  check(
    /FireMD is a notes app for Markdown/.test(res.body),
    `${host} / explains the app without JavaScript`,
    res.body.includes('<noscript>') ? 'noscript copy' : 'no noscript'
  )
  const info = await getPath(host, '/info/')
  check(info.status === 200, `${host} GET /info/ == 200`, String(info.status))
  check(
    /shared Markdown workspace for people and AI agents/.test(info.body),
    `${host} /info/ explains the app`,
    `${info.body.length} bytes`
  )
  // `/app` used to be a second copy of the editor; the entry point is `/` and
  // the path is retired. It must redirect, not answer with a duplicate app.
  for (const retired of ['/app', '/app/']) {
    const legacy = await getPath(host, retired)
    check(
      legacy.status === 301,
      `${host} GET ${retired} == 301 (retired path)`,
      String(legacy.status)
    )
    check(
      legacy.headers.location === '/',
      `${host} ${retired} redirects home`,
      String(legacy.headers.location)
    )
  }

  // The install command the guide hands to an agent has to answer over plain
  // HTTPS, with the modules behind it: a deploy that drops `/cli/` turns
  // `/agent.md` into a dead end, and nothing else would notice.
  const installer = await getPath(host, '/cli/install.sh')
  check(installer.status === 200, `${host} GET /cli/install.sh == 200`, String(installer.status))
  check(
    installer.body.includes('FIREMD_API_KEY=') && installer.body.includes('sha256sum'),
    `${host} installer carries the key and the checksums`,
    `${installer.body.length} bytes`
  )
  const entry = await getPath(host, '/cli/cli.mjs')
  check(entry.status === 200, `${host} GET /cli/cli.mjs == 200`, String(entry.status))
  check(
    entry.body.includes('firemd — token-lean CLI'),
    `${host} /cli/cli.mjs is the CLI`,
    entry.headers['content-type'] ?? 'missing content-type'
  )

  check(
    res.headers['content-type']?.startsWith('text/html'),
    `${host} content-type html`,
    res.headers['content-type'] ?? 'missing'
  )
}

for (const host of HOSTS) {
  try {
    await probeHost(host)
  } catch (error) {
    check(false, `${host} reachable`, error.message)
  }
}

console.log(`\nPASS=${pass} FAIL=${fail}`)
process.exit(fail === 0 ? 0 : 1)
