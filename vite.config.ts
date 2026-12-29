import { readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

/**
 * The version the settings panel shows. Read here, not in the component, so the
 * string in the UI is always the one this build was cut from: `package.json` is
 * the only place it is written (see `src/lib/version.ts`).
 */
const version = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
).version as string

/**
 * `src/App.tsx` is a shell that dynamically imports the app tree, so the boot
 * chunk is tiny — but the browser would only discover that second chunk after
 * fetching, parsing and executing the first one: a whole extra round trip.
 *
 * Declaring it as a modulepreload starts both downloads at once. The shell
 * paints from the small chunk while the big one is already in flight, so the
 * total bytes match a single bundle and interactivity does not regress.
 */
function preloadAppTree(): Plugin {
  return {
    name: 'preload-app-tree',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const appTree = Object.keys(bundle).find((file) => /^assets\/AppTree-[^/]+\.js$/.test(file))
      const html = bundle['index.html']
      if (!appTree || !html || html.type !== 'asset') return
      html.source = String(html.source).replace(
        '</head>',
        `  <link rel="modulepreload" crossorigin href="/${appTree}">\n  </head>`
      )
    },
  }
}

/**
 * In production Hosting serves the static pages at `/info/`, `/pricing/` and so
 * on. The dev server would answer those with the app, so this maps them to the
 * files the build publishes.
 */
function servePublicPages(): Plugin {
  return {
    name: 'serve-public-pages',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const page = req.url?.match(/^\/(info|pricing|downloads|terms|privacy|refund)\/?(?:\?.*)?$/)?.[1]
        if (page) req.url = page === 'info' ? '/landing/index.html' : `/${page}/index.html`
        next()
      })
    },
  }
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  resolve: {
    alias: [
      {
        // `@firebase/firestore` imports re2js with a bare side-effect import, so
        // it cannot be tree-shaken even though only the Pipelines regex
        // evaluators use it (this app uses none of them). Dropping it takes the
        // initial chunk from 296 kB to 249 kB gzip. See
        // src/lib/vendor/re2js-stub.ts and tests/bundle-budget.test.ts.
        find: 're2js',
        replacement: new URL('./src/lib/vendor/re2js-stub.ts', import.meta.url).pathname,
      },
    ],
  },
  plugins: [
    react(),
    tailwindcss(),
    preloadAppTree(),
    servePublicPages(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'FireMD: Markdown notes',
        short_name: 'FireMD',
        description: 'Markdown notes with folders, tags and real-time collaborative editing.',
        // Matches the actual canvas (#ffffff / #1e1e1e); the old #faf9f6 was
        // never a color in the palette, so the installed app flashed off-brand.
        theme_color: '#ffffff',
        background_color: '#ffffff',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        // The identity stays `/app/` on purpose: it is the key the browser used
        // to install the app, and changing it would orphan every existing
        // install. Only the entry point moved.
        id: '/app/',
        // `any` keeps the rounded-square artwork; `maskable` is full bleed with
        // the mark inside the 80% safe circle, so Android's round/squircle
        // masks never clip the flame. Both come from scripts/icons/build.mjs.
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // index.html is intentionally NOT precached: a stale document would
        // reference asset hashes that no longer exist after a deploy. It is
        // fetched network-first and only falls back to cache when offline.
        globPatterns: ['**/*.{js,css,ico,png,svg,woff2}'],
        // The social card is 200 kB that no offline screen ever shows; only
        // crawlers ask for it, and they are never offline.
        // `site/` dresses the public pages (pricing, legal), not the editor.
        globIgnores: ['og-image.png', 'site/**'],
        navigateFallback: null,
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            urlPattern: ({ request }: { request: Request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: { cacheName: 'pages', networkTimeoutSeconds: 3 },
          },
        ],
      },
    }),
  ],
})
