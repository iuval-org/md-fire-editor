import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore'
import { db } from '../firebase'
import { t } from '../i18n/index.ts'
import { lookupDirectoryByEmail, proxyEnabled } from './proxy'

/**
 * Collaborator directory.
 *
 * Each user publishes `userIndex/{sha256(email)}` with their uid and display
 * name (no plaintext email). Client reads are denied by Firestore rules; exact
 * email lookups go through the rate-limited proxy endpoint.
 */
export async function emailHash(email: string): Promise<string> {
  const normalized = email.trim().toLowerCase()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function publishOwnDirectoryEntry(
  uid: string,
  email: string | null | undefined,
  name: string | null | undefined
): Promise<void> {
  if (!db) return
  const displayName = (name || email?.split('@')[0] || t('app.unnamedPerson')).slice(0, 120)

  // Public display name, used by the share panel to label members. Merge, not
  // overwrite: the same document carries the subscription entitlement (D15),
  // which only the server writes and a name change must never wipe.
  await setDoc(
    doc(db, 'profiles', uid),
    { name: displayName, updatedAt: serverTimestamp() },
    { merge: true }
  )

  if (!email) return
  const id = await emailHash(email)
  await setDoc(doc(db, 'userIndex', id), {
    uid,
    name: displayName,
    updatedAt: serverTimestamp(),
  })
}

/** Names are stable enough for a session; reopening the share panel was one read per member. */
const profileNames = new Map<string, string | null>()

export async function getProfileName(uid: string): Promise<string | null> {
  if (!db) return null
  if (profileNames.has(uid)) return profileNames.get(uid) ?? null
  const snap = await getDoc(doc(db, 'profiles', uid))
  const name = snap.exists() ? ((snap.data().name as string) ?? null) : null
  profileNames.set(uid, name)
  return name
}

/**
 * Publish this account's base64-encoded uncompressed P-256 public key on
 * `profiles/{uid}` so collaborators can grant encrypted folder keys.
 */
export async function publishPublicKey(
  uid: string,
  publicKeyB64: string,
  fallbackName?: string
): Promise<void> {
  if (!db) return
  const ref = doc(db, 'profiles', uid)
  const snap = await getDoc(ref)
  const existingName = snap.exists() ? ((snap.data().name as string) ?? '') : ''
  const name = (existingName || fallbackName || t('app.unnamedPerson')).slice(0, 120)
  await setDoc(
    ref,
    { name, encryptionPublicKey: publicKeyB64, updatedAt: serverTimestamp() },
    { merge: true }
  )
}

/** Read a collaborator's published account public key (or null if encryption is not set up). */
export async function getProfilePublicKey(uid: string): Promise<string | null> {
  if (!db) return null
  const snap = await getDoc(doc(db, 'profiles', uid))
  if (!snap.exists()) return null
  const key = snap.data().encryptionPublicKey
  return typeof key === 'string' && key.length > 0 ? key : null
}

export interface DirectoryEntry {
  uid: string
  name: string
}

export async function lookupByEmail(email: string): Promise<DirectoryEntry | null> {
  if (!proxyEnabled) return null
  return lookupDirectoryByEmail(email)
}
