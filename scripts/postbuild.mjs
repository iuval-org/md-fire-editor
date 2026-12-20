// Publishing layout, after `vite build`:
//
//   /        the single-page app, built by Vite: the editor, first frame
//   /info/   the static page that explains the product, for crawlers, link
//            previews and the OAuth review
//   /cli/    the agent CLI as static files plus the generated installer, so
//            `/agent.md` can be followed without a checkout (cli-bundle.mjs)
//
// Vite writes the app to the output root and this script used to move it down to
// `/app/`, because Google's review fetched `/` without JavaScript and read an
// empty shell as "behind a login". The app now carries the explanation in a
// `<noscript>` block, so `/` can be the editor itself and the readable page can
// live at `/info/`.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const appIndex = join(dist, 'index.html')
const infoDir = join(dist, 'info')
const landing = join(root, 'landing', 'index.html')

if (!existsSync(appIndex)) {
  console.error('postbuild: dist/index.html is missing, run `vite build` first')
  process.exit(1)
}
if (!existsSync(landing)) {
  console.error('postbuild: landing/index.html is missing')
  process.exit(1)
}
// The note chunk is the one the first note needs and the last one the browser
// discovers. It is a dynamic import *inside* AppTree, so its request only starts
// once AppTree has executed — a second serialised round trip on a cold visit.
// Vite emits its own preload for AppTree (a dynamic import from the entry chunk,
// which its plugin can see) but not for a chunk one level deeper. The hash only
// exists after the build, which is why this lives here and not in index.html.
const noteChunk = readdirSync(join(dist, 'assets')).find(
  (name) => name.startsWith('NotePane-') && name.endsWith('.js')
)
if (!noteChunk) {
  console.error('postbuild: no NotePane chunk in dist/assets')
  process.exit(1)
}
const noteHref = `/assets/${noteChunk}`
const shell = readFileSync(appIndex, 'utf8')
if (!shell.includes(noteHref)) {
  const link = `<link rel="modulepreload" crossorigin href="${noteHref}">`
  // Anchored on the last preload Vite emitted, not on the stylesheet: AppTree is
  // what paints the shell, so the note chunk must not be fetched ahead of it.
  const preloads = [...shell.matchAll(/<link rel="modulepreload"[^>]*>/g)]
  const anchor = preloads.length
    ? preloads[preloads.length - 1][0]
    : (shell.match(/<link rel="stylesheet"[^>]*>/) ?? [])[0]
  if (!anchor) {
    console.error('postbuild: no link to anchor the NotePane preload')
    process.exit(1)
  }
  writeFileSync(appIndex, shell.replace(anchor, `${anchor}${link}`))
  console.log(`postbuild: preloaded ${noteChunk}`)
}

if (!existsSync(infoDir)) mkdirSync(infoDir, { recursive: true })
copyFileSync(landing, join(infoDir, 'index.html'))

// A stale copy of the old layout (`dist/app/index.html`) would keep serving the
// app from its retired path; firebase.json redirects that path home.
if (existsSync(join(dist, 'app'))) rmSync(join(dist, 'app'), { recursive: true })

// Desktop installers are build artifacts, not source: copy whatever `desktop/`
// produced and write the manifest `/downloads/` reads.
const { publishDownloads } = await import('./downloads.mjs')
publishDownloads()

// The agent CLI is published as static files under `/cli/`, installer included,
// so `/agent.md` can be followed by an agent that has nothing but sh, curl and
// node. Without the public key the installer cannot write `.env`, and a CLI that
// cannot reach Firestore is worse than a 404: skip and say so.
const { envApiKey, publishCli } = await import('./cli-bundle.mjs')
const apiKey = envApiKey()
if (!apiKey) {
  // Without the key `src/firebaseConfig.ts` resolves to empty strings, the app
  // boots with `auth === null` and "Sign in" does nothing: the deploy looks
  // fine and silently loses login (and every Firestore-backed feature). Fail
  // the build instead of publishing that.
  console.error('postbuild: missing the public Firebase web key (VITE_FIREBASE_API_KEY or')
  console.error('FIREMD_API_KEY in .env or the environment). Copy .env.example to .env and')
  console.error('fill it from `firebase apps:sdkconfig WEB <appId> --project md-sync-app`.')
  process.exit(1)
}
publishCli({ apiKey })

console.log('postbuild: / is the app, /info/ is the page that explains it')
