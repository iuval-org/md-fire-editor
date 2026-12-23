import { initializeApp, type FirebaseApp } from 'firebase/app'
import {
  getToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck,
} from 'firebase/app-check'
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type PopupRedirectResolver,
  GoogleAuthProvider,
  signOut,
  type User,
} from 'firebase/auth'
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore'
import firebaseConfig from './firebaseConfig'
import { scheduleAppCheck } from './lib/appCheckSchedule.ts'
import { t } from './i18n/index.ts'

/**
 * Firebase's browser popup resolver, minus the startup load.
 *
 * Auth reads `_shouldInitProactively` and, when it is true (every mobile
 * browser, and Safari), awaits `_initialize` before it reports the session.
 * Turning it off takes the iframe off the first frame; `warmSignIn` calls
 * `_initialize` on this same instance once the shell has painted, so the popup
 * still opens straight from the tap (Safari blocks one opened after an await).
 *
 * Both names are Firebase internals. If an upgrade renames them the failure is
 * safe either way — the getter is ignored and startup is as slow as before, or
 * the warm-up is a no-op and Safari's first tap reports `popup-blocked`, which
 * the sign-in screen already explains — and `tests/auth-resolver.test.ts`
 * fails so the upgrade is noticed.
 */
type ResolverInternals = { _initialize(auth: Auth): Promise<unknown> }
let popupResolver: ResolverInternals | null = null

/**
 * Built on demand: outside a browser (tests, the Node build) Firebase exports an
 * error object in place of the resolver class, and `class … extends` on it would
 * throw at import time. `undefined` there means "let Auth pick its default".
 */
function deferredPopupResolver(): PopupRedirectResolver | undefined {
  const Base = browserPopupRedirectResolver as unknown
  if (typeof Base !== 'function') return undefined
  class DeferredPopupResolver extends (Base as new () => ResolverInternals) {
    constructor() {
      super()
      popupResolver = this
    }
    get _shouldInitProactively(): boolean {
      return false
    }
  }
  return DeferredPopupResolver as unknown as PopupRedirectResolver
}

let app: FirebaseApp | null = null
let authInstance: Auth | null = null
let dbInstance: ReturnType<typeof initializeFirestore> | null = null
let appCheckInstance: AppCheck | null = null
let startAppCheckFn: (() => void) | null = null

try {
  if (firebaseConfig.apiKey && firebaseConfig.projectId) {
    const createdApp = initializeApp(firebaseConfig)
    app = createdApp

    // App Check is enabled automatically when a reCAPTCHA Enterprise site key is
    // provided at build time. The provider is the Enterprise one because its
    // keys can be created and scoped per domain through the API, which is how
    // the key for firemd.app was provisioned; a v3 key has to be clicked
    // together in a console.
    //
    // Enforcement is deliberately still off in the console: the CLI and the
    // desktop app call Identity Toolkit and Firestore over REST with no App
    // Check token (`grep -r AppCheck agent desktop` finds nothing), so flipping
    // it would cut `firemd login` and every `mdfire` command. In monitor mode
    // the SDK only mints tokens, and the console shows how much traffic we
    // would already be rejecting.
    // It is scheduled by `scheduleAppCheck`, because the reCAPTCHA Enterprise
    // provider is the heaviest script on the boot path: measured at 265 ms of
    // script eval, ahead of the app's own entry chunk, and the owner of both long
    // tasks in a cold trace. Nothing on the first frame consumes a token — the
    // console only records what it would have rejected — so the provider has no
    // claim on the paint.
    //
    // That module starts it after the page has loaded *and* the user has been
    // quiet for two seconds, at once if the tab goes hidden, and after thirty
    // seconds regardless. The plain settle delay it replaces cleared the paint
    // but spent the same 265 ms block on the first keystrokes; `load` alone lands
    // at ~44 ms, before the React render that paints, and a bare
    // `requestIdleCallback` fires in the gaps between module fetches — both were
    // measured, and both still started the reCAPTCHA fetch before 90 ms.
    //
    // The cost is deliberate: in monitor mode the console no longer sees the
    // requests of a page's first two quiet seconds, nor the sign-in request
    // itself (see below). Nothing is enforced, so nothing breaks — but before
    // enforcement is turned on, both waits have to go. The key and the call are
    // further down, once Auth exists.

    // `initializeAuth` rather than `getAuth`, because of what `getAuth` does with
    // the popup/redirect resolver: given one at init, Auth *awaits* its iframe
    // (apis.google.com → gapi_iframes → /__/auth/iframe.js, ~130 kB) before it
    // reports the session on every mobile browser and on Safari — and the shell
    // paints nothing but "Loading…" until the session is known. That put a
    // sign-in iframe on the critical path of every phone's first frame, for a
    // control most visits never touch. `DeferredPopupResolver` is the same
    // resolver with the early load turned off; `warmSignIn` loads it after the
    // paint instead.
    //
    // localStorage first: the old `setPersistence(browserLocalPersistence)`
    // kept sessions there, and the persistence manager finds an existing user in
    // any listed store and moves it to the first one, so nobody is signed out.
    authInstance = initializeAuth(app, {
      persistence: [browserLocalPersistence, indexedDBLocalPersistence, browserSessionPersistence],
      popupRedirectResolver: deferredPopupResolver(),
    })

    // Signed-in sessions only while App Check is in monitor mode. A visitor's
    // workspace lives in localStorage and makes no Firestore call there is a
    // token to attach to, yet the provider cost them ~1.75 s of phone CPU
    // (reCAPTCHA's 350 kB script, its iframe and worker) a couple of seconds
    // into the visit — measured in a mobile Lighthouse trace. It starts the
    // first time Auth reports a user, still behind `scheduleAppCheck`, and is
    // never torn down on sign-out: the provider is per app, and initialising
    // it twice throws.
    //
    // When `VITE_APPCHECK_ENFORCE=true`, App Check moves to startup (before any
    // Auth or Firestore call) so enforced services do not reject early requests
    // (see docs/proxy.md §9 for the full rollout path once E2/E4/D4 land).
    const appCheckKey = import.meta.env.VITE_APPCHECK_SITE_KEY as string | undefined
    const appCheckEnforced = import.meta.env.VITE_APPCHECK_ENFORCE === 'true'
    const startAppCheck = () => {
      if (appCheckInstance || !appCheckKey) return
      try {
        appCheckInstance = initializeAppCheck(createdApp, {
          provider: new ReCaptchaEnterpriseProvider(appCheckKey),
          isTokenAutoRefreshEnabled: true,
        })
      } catch (e) {
        // A bad or revoked key must not take the app down while unenforced.
        console.warn('App Check init failed:', e)
      }
    }
    if (appCheckKey) {
      startAppCheckFn = startAppCheck
      if (appCheckEnforced) {
        startAppCheck()
      } else {
        const stopWatching = onAuthStateChanged(authInstance, (user) => {
          if (!user) return
          stopWatching()
          scheduleAppCheck(startAppCheck)
        })
      }
    }

    dbInstance = initializeFirestore(app, {
      // The SDK's default LRU threshold is 40 MB of serialised documents, and an
      // open note keeps its body in there twice (the sidebar query and the note
      // document). 20 MB is well above what a session reads and bounds the cache
      // on machines with less memory than the one it was tuned on.
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
        cacheSizeBytes: 20 * 1024 * 1024,
      }),
      ignoreUndefinedProperties: true,
    })
  }
} catch (e) {
  console.warn('Firebase init failed:', e)
}

export const auth = authInstance
export const db = dbInstance

/**
 * Token de App Check para autenticar `X-FireMD-Client: web` ante el proxy.
 * Si App Check aún no arrancó (esperando `scheduleAppCheck`), se inicia acá
 * para que la primera escritura web no caiga al pool de agente.
 */
export async function getAppCheckToken(): Promise<string | null> {
  if (!appCheckInstance) startAppCheckFn?.()
  if (!appCheckInstance) return null
  try {
    const result = await getToken(appCheckInstance, false)
    return result?.token || null
  } catch {
    return null
  }
}

export function isFirebaseReady(): boolean {
  return !!app && !!auth && !!db
}

export interface AuthUser {
  uid: string
  displayName: string | null
  email: string | null
  photoURL: string | null
}

const provider = new GoogleAuthProvider()
provider.setCustomParameters({ prompt: 'select_account' })

export type SignInFailure =
  | 'blocked-referer'
  | 'popup-blocked'
  | 'cancelled'
  | 'unsupported'
  | 'unknown'

export interface SignInResult {
  user: User | null
  failure: SignInFailure | null
  message: string | null
}

function classifySignInError(error: unknown): { failure: SignInFailure; message: string } {
  const code = (error as { code?: string })?.code ?? ''
  const message = (error as Error)?.message ?? String(error)

  if (code.includes('requests-from-referer') || message.includes('requests-from-referer')) {
    return {
      failure: 'blocked-referer',
      message:
        t('signIn.blockedReferer'),
    }
  }
  if (code === 'auth/popup-blocked') {
    return { failure: 'popup-blocked', message: t('signIn.popupBlocked') }
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return { failure: 'cancelled', message: t('signIn.cancelled') }
  }
  if (code === 'auth/operation-not-supported-in-this-environment') {
    return { failure: 'unsupported', message: t('signIn.unsupported') }
  }
  return { failure: 'unknown', message }
}

export async function signInWithGoogle(): Promise<SignInResult> {
  if (!auth) return { user: null, failure: 'unknown', message: t('error.firebaseNotConfigured') }
  try {
    const cred = await signInWithPopup(auth, provider)
    return { user: cred.user, failure: null, message: null }
  } catch (e) {
    console.error('Google sign-in error:', e)
    const { failure, message } = classifySignInError(e)
    return { user: null, failure, message }
  }
}

let signInWarmed = false

/**
 * Loads the popup resolver's iframe ahead of the click, once nobody is signed
 * in. See `DeferredPopupResolver` for why this is not done at startup.
 */
export function warmSignIn(): void {
  if (!auth || signInWarmed) return
  signInWarmed = true
  const resolver = popupResolver
  if (!resolver || typeof resolver._initialize !== 'function') return
  void resolver._initialize(auth).catch(() => undefined)
}

export async function signOutUser(): Promise<void> {
  if (!auth) return
  await signOut(auth)
}
