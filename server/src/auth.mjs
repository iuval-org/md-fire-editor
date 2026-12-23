// Verificación del ID token y App Check de Firebase. Dinámico para que el core
// no dependa del SDK: los tests inyectan verificadores falsos.
let auth = null
let appCheck = null

async function adminApp() {
  const { applicationDefault, getApps, initializeApp } = await import('firebase-admin/app')
  if (!getApps().length) {
    initializeApp({
      credential: applicationDefault(),
      ...(process.env.GOOGLE_CLOUD_PROJECT ? { projectId: process.env.GOOGLE_CLOUD_PROJECT } : {}),
    })
  }
}

async function adminAuth() {
  if (auth) return auth
  await adminApp()
  const { getAuth } = await import('firebase-admin/auth')
  auth = getAuth()
  return auth
}

async function adminAppCheck() {
  if (appCheck) return appCheck
  await adminApp()
  const { getAppCheck } = await import('firebase-admin/app-check')
  appCheck = getAppCheck()
  return appCheck
}

export async function verifyFirebaseAppCheckToken(token) {
  if (typeof token !== 'string' || !token) return null
  const service = await adminAppCheck()
  try {
    const result = await service.verifyToken(token)
    return result?.appId ? result : null
  } catch {
    return null
  }
}

export async function verifyFirebaseIdToken(token) {
  const service = await adminAuth()
  try {
    const decoded = await service.verifyIdToken(token, true)
    // Los claims viajan al proxy: `subscriptionUntil` es el entitlement de la
    // suscripción (D15) y así el hot path no gasta una lectura por operación.
    return {
      uid: decoded.uid,
      email: decoded.email ?? null,
      emailVerified: decoded.email_verified === true,
      claims: decoded,
    }
  } catch {
    return null
  }
}

/**
 * Escribe el claim del entitlement (D15). Es el camino rápido del proxy: el
 * token ya verificado dice hasta cuándo tiene acceso la cuenta, sin una lectura
 * por operación. Los claims que no son nuestros se conservan.
 *
 * El cliente refresca su token al volver del checkout y Firebase lo refresca
 * solo cada hora, así que un cambio de plan tarda como mucho ese rato en llegar
 * al proxy — y `subscriptionUntil` es absoluto, así que un token viejo caduca
 * solo y no puede dar acceso de más.
 */
export async function setSubscriptionClaim(uid, claim) {
  const service = await adminAuth()
  const user = await service.getUser(uid)
  await service.setCustomUserClaims(uid, { ...(user.customClaims ?? {}), ...claim })
}
