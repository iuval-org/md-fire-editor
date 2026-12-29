// Punto de entrada de Cloud Run: cablea el store real, la verificación de ID
// tokens y el MoR. Todo lo demás (core, http) es inyectable y testeable.
import http from 'node:http'
import { createGcsBlobStore } from './attachments.mjs'
import {
  setSubscriptionClaim,
  verifyFirebaseAppCheckToken,
  verifyFirebaseIdToken,
} from './auth.mjs'
import { createFirestoreStore, createNotesWatcher } from './firestore.mjs'
import { CREDIT_PACKS } from './core.mjs'
import { METRIC_EVENTS_PER_MINUTE, createProxyHandler } from './http.mjs'
import { createPolar } from './providers/polar.mjs'
import { createProxyRateLimiters } from './rateLimit.mjs'
import { createSubscriptionLimiter } from './subscription.mjs'

const port = Number(process.env.PORT ?? 8080)

/**
 * Polar es el MoR: cobra, factura y liquida. Lemon Squeezy ya no acepta altas
 * nuevas (cierra el 31-mar-2027), así que el adaptador es el de Polar.
 */
function buildCheckout() {
  const {
    POLAR_ACCESS_TOKEN,
    POLAR_PRODUCT_ID,
    POLAR_CUSTOM_PRODUCT_ID,
    POLAR_TEAM_PRODUCT_ID,
    POLAR_SUBSCRIPTION_PRODUCT,
    POLAR_WEBHOOK_SECRET,
    POLAR_SERVER,
  } = process.env
  if (!POLAR_ACCESS_TOKEN) return null
  // Un producto por pack: así el dashboard de Polar muestra uno por cada pack.
  // La suscripción es su propio producto recurrente (D15).
  return createPolar({
    accessToken: POLAR_ACCESS_TOKEN,
    productId: POLAR_PRODUCT_ID,
    customProductId: POLAR_CUSTOM_PRODUCT_ID,
    // Suscripción recurrente del plan Equipo ($12/mes, hasta 5 seats).
    teamProductId: POLAR_TEAM_PRODUCT_ID,
    subscriptionProductId: POLAR_SUBSCRIPTION_PRODUCT,
    products: Object.fromEntries(
      CREDIT_PACKS.map((pack) => [pack, process.env[`POLAR_PRODUCT_${pack}`]])
        .filter(([, id]) => Boolean(id))
    ),
    webhookSecret: POLAR_WEBHOOK_SECRET,
    server: POLAR_SERVER === 'sandbox' ? 'sandbox' : 'production',
  })
}

let checkout = null
try {
  checkout = buildCheckout()
} catch (error) {
  console.warn(`checkout deshabilitado: ${error.message}`)
}

const store = await createFirestoreStore()

let blobStore = null
const bucketName = process.env.STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET
if (bucketName) {
  try {
    const { getStorage } = await import('firebase-admin/storage')
    blobStore = createGcsBlobStore(getStorage().bucket(bucketName))
  } catch (error) {
    console.warn(`attachments deshabilitados: ${error.message}`)
  }
}

// Techo antiabuso por minuto de las operaciones cubiertas por el plan: en
// memoria del proceso (no cuesta lecturas) y se limpia solo.
const subscriptionLimiter = createSubscriptionLimiter()
const metricsLimiter = createSubscriptionLimiter({ limit: METRIC_EVENTS_PER_MINUTE })
const rateLimiters = createProxyRateLimiters()
setInterval(() => {
  subscriptionLimiter.prune()
  metricsLimiter.prune()
  rateLimiters.prune()
}, 60_000).unref()

const handler = createProxyHandler({
  store,
  blobStore,
  verifyIdToken: verifyFirebaseIdToken,
  verifyAppCheckToken: verifyFirebaseAppCheckToken,
  checkout,
  setClaim: setSubscriptionClaim,
  subscriptionLimiter,
  metricsLimiter,
  rateLimiters,
  watchNotes: createNotesWatcher(),
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
})

const server = http.createServer(handler)
server.listen(port, () => {
  console.log(`firemd-proxy escuchando en :${port}${checkout ? '' : ' (sin checkout)'}`)
})

// Cloud Run manda SIGTERM al desplegar: dejar de aceptar y salir.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 5000).unref()
  })
}
