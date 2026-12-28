# End-to-end encryption: threat model, options and rollout

**Status**: approved (28 Dec 2026) — build opt-in encrypted folders (§10).
**Date**: 22 Dec 2026 (approved 28 Dec 2026). **Ticket**: #27.
**Evidence**: a spike against the real proxy, the current `firestore.rules`, a real browser and
Rust. Code in [`spikes/e2ee/`](spikes/e2ee/), recorded output in
[`spikes/e2ee/RESULT.txt`](spikes/e2ee/RESULT.txt).

## 1. Answer

**Can we make note content unreadable to the operator? Yes, at a cost, with one limit that has to
be said out loud.**

- Encrypting on the client works with today's proxy and today's rules. The spike created a note,
  wrote it through the proxy and read it on a second device. A dump of the whole database holds none
  of the text.
- **Titles, tags and folder names can be encrypted too.** The sidebar query filters on `memberIds`
  and sorts by `updatedAt`. It never uses a title or a tag, so there is no reason to settle for a
  hybrid that leaks them.
- **The meter survives unchanged.** It charges per operation, not per byte.
- **The limit:** on the web, the operator also ships the JavaScript that holds the key. E2EE
  protects what is *stored*. It does not stop an operator who decides to serve a malicious build.
  "Nobody but you can read it" is not a claim the web app can make. "We cannot read what we store"
  is.
- CMEK does not answer the question. It protects the disk, and the operator reads through the API.

**Recommendation:** an opt-in **encrypted folder**, off by default, with content, titles, tags and
folder names encrypted. Ship it private and web-only first, then add agents and desktop, then
sharing.

| Option | Verdict | Deciding evidence |
|---|---|---|
| **a. CMEK** | **Feasible, but does not meet the goal** | Firestore decrypts for any authorised reader; only disk, indexes and backups are covered (§4) |
| a2. KMS envelope inside the proxy | **Not feasible** for this goal | Blocker: clients read Firestore directly, and the proxy would still see plaintext (§4) |
| **b. Application-layer E2EE** | **Feasible with cost** | Spike, §3. The cost is recovery, agents and sharing (§5) |
| **c. Hybrid, plaintext titles and tags** | **Feasible with cost, not recommended** | Same key machinery as (b), and it leaks the most identifying part |
| **d. Full E2EE including metadata** | Split: **descriptive metadata feasible with cost** (recommended); **structural metadata not feasible** | Rules and the sidebar query need `memberIds`, `roles`, `updatedAt` in the clear (§6.1) |

### Corrections to the ticket

Reading the code changed several premises:

| The ticket says | The code says |
|---|---|
| `agents/{id}` stores agent API tokens | It stores a name, kind, version and dates (`validAgent`, `firestore.rules:612`). The refresh token lives only in `~/.config/firemd/credentials.json`, mode 0600 (`agent/auth.mjs:297`) |
| The directory is an enumerable digest | It is worse: `userIndex/{sha256(email)}` also stores the **email in plaintext** (`src/lib/directory.ts:40-45`). See §7 |
| The proxy compacts blocks, so it must read them | **The client compacts.** It builds the snapshot (`src/lib/collab/provider.ts:816`) and the proxy stores it and deletes the listed ids (`server/src/core.mjs:599`) |
| `ring`/`age`/`syn` are already in `desktop/Cargo.lock` | `ring` is, transitively. `age` is not. `syn` parses Rust macros and is unrelated to crypto |

## 2. Threat model

"Operator" means us: anyone with IAM on the GCP project. The columns are what each option leaves
that adversary able to read.

| Adversary | Today | a. CMEK | E2EE (recommended design) |
|---|---|---|---|
| **A1. Project admin or insider**, reading through the console or Admin SDK | Everything | Everything | Structural metadata and ciphertext |
| **A2. Google as infrastructure** | Everything | Everything while the key is enabled | Structural metadata and ciphertext |
| **A3. Database breach** (leaked export, backup or PITR clone) | Everything | An export is plaintext; raw disk and backups are protected | Structural metadata and ciphertext, open to offline guessing of weak passphrases (§5.2) |
| **A4. Subpoena for stored data** | Everything | Everything | Structural metadata and ciphertext |
| **A5. Leaked service-account key** | Everything, plus writes | Everything, plus writes | Ciphertext, plus **writes**: it can delete, roll back or swap a public key (§5.4) |
| **A6. Another user without access** | Blocked by rules | Blocked by rules | Blocked by rules and by keys |
| **A7. Operator serving malicious JavaScript**, by choice or by order | Everything | Everything | **Everything the user opens on the web** |

**The design must defeat A1 to A5 for confidentiality.** It explicitly does not defeat:

- **A7 on the web.** The desktop app and the CLI are better placed because their binaries are
  installed once. They still come from us, and neither has reproducible builds.
- **Malware or a hostile extension on the client.** Plaintext and keys are there by definition.
- **A member who already read a note.** Unsharing cannot make them forget it. Same as today.
- **A model provider.** An agent that decrypts a note sends it to whichever LLM it uses.
- **A user who loses every key.** The data is gone and we cannot help (§5.3).
- **Traffic analysis.** Sizes, times and who edits with whom stay visible (§7).

## 3. The spike

**Path proven:** create a note, encrypt it on the client, write it through the proxy, read and
decrypt it on a second device.

| Piece | What ran |
|---|---|
| Proxy | `server/src/index.mjs`, unmodified, verifying ID tokens, on the Firestore and Auth emulators |
| Rules | `firestore.rules`, unmodified. Every client read goes through them |
| Device A | Node with WebCrypto. The only process that starts with plaintext |
| Device B | Headless Chromium 149 with an empty profile, its own sign-in and only the passphrase |
| Agent | A separate anonymous account with `node:crypto`, a P-256 key and **no passphrase** |
| Desktop | A Rust binary with `ring` 0.17.14, `flate2` 1.1.11 and `p256` 0.13 |
| Operator | An Admin SDK dump of every document, searched as text and at the three base64 alignments |

```text
PASS  second device decrypts the title
PASS  second device decrypts the body, including the agent edit
PASS  second device rebuilds the Yjs document from snapshot + tail
PASS  a wrong passphrase is rejected
PASS  a flipped ciphertext byte is rejected
PASS  ciphertext served as another note is rejected
PASS  Rust reads the same bytes by passphrase and by grant
PASS  operator dump (10 documents) holds no secret phrase
PASS  requests sent by device A hold no secret phrase
PASS  control: the search finds every phrase as text and in base64
PASS  control: the same search does find a plaintext note
```

To repeat it, set `CHROME` to a Chromium-family binary and run:

```bash
npm ci && npm --prefix server ci
node scripts/java-env.mjs firebase emulators:exec --only firestore,auth \
  --project demo-firemd "node docs/spikes/e2ee/run.mjs"
```

**What it does not prove.** It ran on emulators, not in production. It does not touch the app's UI
or `FirestoreYjsProvider`. The keyring travels in the body's header because a new collection needs a
rules change, which this ticket excludes. The grant reaches the agent through a local file that
stands in for the loopback handshake. Safari and Firefox were not run.

## 4. Option (a): encryption at rest

**CMEK.** Firestore already encrypts at rest with Google's keys. CMEK swaps in a key from our Cloud
KMS. According to the [Firestore CMEK docs](https://docs.cloud.google.com/firestore/native/docs/cmek):

- It covers data at rest, including indexes and backups. It does **not** cover data in memory or in
  transit, or database metadata.
- Firestore checks the key every 5 minutes, not per request. An authorised read returns plaintext,
  so the console and the Admin SDK see exactly what they see today.
- The KMS audit log records that periodic use, so it cannot say who read which note. That needs
  Firestore [Data Access audit logs](https://docs.cloud.google.com/firestore/native/docs/audit-logging),
  which are independent of CMEK.
- It can only be set when a database is created. Ours would need a restore, clone or import into a
  new one.
- Disabling the key stops the whole database for every user. It is a kill switch, not a privacy
  control.

**Buys:** crypto-shredding and a compliance checkbox. **Does not stop** A1, A2, A4 or A5.

**a2: the proxy encrypts with KMS before writing.** This would separate Firestore access from key
access. It fails here for two reasons. Web, desktop and CLI read Firestore directly (`onSnapshot`,
REST), so every read would have to move behind the proxy. And the proxy, which we run, would still
hold plaintext.

## 5. Recommended key design

### 5.1 Hierarchy

```text
passphrase ──PBKDF2──▶ KEK ──wraps──┐
recovery key ─────────HKDF──▶ KEK ──┼──▶ UMK   account master key, 1 per account
passkey (PRF), optional ────▶ KEK ──┘     │
                                          ├──wraps──▶ account private key (P-256)
                                          │                 ▲ public half is published
                                          ▼                 │
                              FK   folder key, per epoch ───┘ one grant per member or agent
                                          │
                                          └──wraps──▶ CK   note key ──▶ title, tags, body,
                                                                        Yjs blocks, snapshot
```

**Granularity: a key per note, wrapped by a key per folder.**

- *Per vault* is too coarse: sharing one folder would hand over everything.
- *Per note only* is too expensive: sharing a 500-note folder with 4 people is 2,000 wraps.
- The folder is already the ACL unit (`aclOf`, `firestore.rules:70`), so with folder keys that share
  is **4 grants**. A note with its own ACL wraps its CK straight to each member.

**Primitives**, chosen because all three runtimes have them:

| Use | Choice | Web | Node | Rust |
|---|---|---|---|---|
| Content and wrapping | AES-256-GCM, random 96-bit nonce | WebCrypto | `node:crypto` | `ring` |
| Passphrase | PBKDF2-HMAC-SHA256, 600,000 rounds | WebCrypto | `node:crypto` | `ring` |
| Grants | ephemeral-static ECDH P-256 + HKDF-SHA256 | WebCrypto | `node:crypto` | **`p256`** + `ring` |
| Compression | gzip before encrypting | `CompressionStream` | `node:zlib` | `flate2` |

Desktop needs one **new** crate. `ring::agreement` only has `EphemeralPrivateKey`, with no way to
load a stored key, so it cannot open a grant. X25519 would also work
([MDN data](https://github.com/mdn/browser-compat-data): Chrome 133, Firefox 130, Safari 17), but it
narrows browser support and `ring` has the same limit there.

### 5.2 Derivation

**PBKDF2 at 600,000 rounds, with a generated passphrase.**
[OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) prefers
Argon2id and gives 600,000 as the PBKDF2 floor. Argon2id is stronger per guess, but it needs wasm:
a dependency, bundle weight, and `'wasm-unsafe-eval'` in a CSP that does not allow it today
(`firebase.json:43`). Loosening `script-src` weakens the page that holds the keys.

The real risk is A3: whoever has the database can guess passphrases offline. No KDF rescues a weak
one. So the app **generates** six random words (about 77 bits) and does not accept a short one typed
by hand. The keyring stores `kdf` and its parameters, so Argon2id can be added later without
re-encrypting any note.

A **device-held key alone is not enough**. Safari deletes script-writable storage, IndexedDB
included, after 7 days without interaction unless the app is on the home screen
([WebKit](https://webkit.org/tracking-prevention/)). The unlocked key can be cached there as a
non-extractable `CryptoKey`, but only as a cache.

### 5.3 Recovery

At setup the user gets a **recovery key** (256 random bits, downloadable) and must confirm they saved
it. Either the passphrase or the recovery key opens the account. Changing the passphrase rewraps one
key, not the notes.

**The trade, in the words the UI should use:** *"If you lose both your passphrase and your recovery
key, your encrypted notes are gone. We cannot reset them."* There is no escrow. An escrow key we
hold would bring back A1 to A5.

A passkey (WebAuthn PRF) can be a third way in. It cannot be the only one: MDN data lists PRF on
`get()` as unsupported in Safari.

### 5.4 Agents, CLI and desktop

**Mechanism: a key pair per device, and a grant the user approves in the browser.** The private key
is generated on the device and never leaves it (0600 file next to `credentials.json`, or the OS
keychain). It maps onto the two logins that already exist:

| Login today | Identity | What it is granted |
|---|---|---|
| `firemd login`, desktop | The person's account | The **UMK**: same reach as the person |
| `firemd login --agent` | A separate anonymous account | Only the **folder keys** of what was shared with it |

**Delivery.** The CLI already opens the browser and listens on 127.0.0.1 with a one-time nonce
(`agent/auth.mjs:159`, `:258`). It adds its public key to that URL. The page, already unlocked, asks
for confirmation and posts the wrapped key back with the refresh token. **The key never passes
through our server.** After that the agent or MCP server runs headless.

A machine without a browser uses the slow path: the device publishes its public key, the user
compares a short fingerprint on both screens, and the wrapped key travels through Firestore.

**Public keys are the weak point.** A5 could replace a member's public key and receive the next
grant. Clients therefore pin the key they first saw, warn when it changes, and offer fingerprint
comparison. Adding a person by email is trust on first use, and the UI should say so.

### 5.5 Sharing and revocation

- **Share:** wrap the FK to the new member's public key. One write per member, plus today's ACL
  write. Someone who never set up encryption has no public key and must do that first.
- **Unshare:** rules cut access at once, exactly as today. The owner's client then creates a new FK
  epoch and grants it to those who remain. New writes use it. Old notes are re-keyed on their next
  save, not in bulk.
- **What rotation means:** the removed member cannot read anything written afterwards. Old text they
  could already open stays readable only if they kept a copy, or get the ciphertext from the
  operator.
- **Moving a note out of a shared folder** needs a new CK and a re-encrypted body. Rewrapping is not
  enough, because the members know the old CK.
- **Links** (`link-view`, `link-edit`): the key goes in the URL fragment, which browsers do not send
  to the server. Turning the link off means rotating the CK.

### 5.6 Envelope

The spike's format: `version | flags | nonce | ciphertext + tag`. The authenticated data names the
slot (`{noteId}/body`, `/title`, `/update`, `/snapshot`), so the server cannot serve one note's text
as another's. The product version must add two things:

- **A key id**, so readers know which epoch to use during a rotation.
- **The note version**, inside the authenticated data. A server can still serve an old copy of the
  whole note. A client that remembers the last version it saw can detect that; a new device cannot.

## 6. Blockers

### 6.1 Index queries: resolved

| Query | Needs in the clear | With E2EE |
|---|---|---|
| Notes list (`src/lib/notes.ts:211-212`) | `memberIds`, `updatedAt` | Works as is. The spike created such a note under current rules |
| Folders list (`src/lib/notes.ts:230-231`) | `memberIds`, **`name`** | Drop `orderBy('name')`: the client already sorts (`src/lib/sorting.ts:66`) |
| Tag filter (`src/AppTree.tsx:2029`) and quick switcher | nothing | Already in memory |
| CLI `ls`, `search`, name lookup | `memberIds`, `updatedAt` | Already filters in memory after listing. Decrypts first |

No local index or metadata mirror is needed. The list already downloads every title. Decrypting
1,000 of them takes 10 ms.

**Structural metadata cannot be encrypted on this architecture.** Rules read `memberIds`, `roles`,
`access`, `aclSource` and `folderId` on every request. Hiding them means dropping Firestore rules
for another access system: a different product.

### 6.2 The proxy: still the control point

It keeps ACL, quota, balance, idempotency and version conflicts. None of them look at the text
(`chargeFor`, `server/src/core.mjs:195`). Two things change:

- **It stops enforcing content limits.** It can cap ciphertext size, but "250,000 characters" becomes
  the client's job.
- **It must refuse plaintext writes to an encrypted note.** A cached web bundle or an old CLI would
  otherwise save readable text, or append to ciphertext and destroy the note. **This guard has to
  ship before the first encrypted note exists.** Direct writes need the same check in the rules.

Current limits that ciphertext hits, measured:

| Case | Ciphertext | Today |
|---|---|---|
| Title of 300 characters | 440 characters | Rejected, limit is 300. Needs its own field |
| Tags | one blob | A tag over 50 characters is rejected. Goes in the same field |
| Body of 250,000 B, no gzip | 333,381 characters | Accepted with `maxChars: 600000` |
| Canvas of 600,000 B, no gzip | 800,045 characters | Rejected. Needs gzip, or a lower canvas limit when gzip is not enough |

### 6.3 Agents, MCP and CLI: resolved, and the largest piece of work

Mechanism in §5.4. The spike's agent read and wrote with a granted key and no passphrase. PR #53
moves agent writes to the proxy. Do that first, so there is one write path to encrypt.

### 6.4 Sharing and revocation: feasible with cost

Mechanism in §5.5. The spike proves a grant to a second identity. **Rotation was not exercised.**

### 6.5 Collaboration: resolved

The server never merges Yjs updates. The spike wrote three encrypted blocks, had the client fold two
into an encrypted snapshot, and rebuilt the document in the browser from snapshot plus tail. Three
details:

- `hash` must cover the **ciphertext**. Today it is a SHA-256 prefix of the plaintext update
  (`provider.ts:657`), which lets the server confirm a guess.
- `stateVector` reveals edit counts per client, and nothing reads it. Send an empty one.
- During a rotation, peers may hold different epochs. Readers keep old keys, and the key id picks one.

### 6.6 Runtime parity: resolved for reading

WebCrypto, `node:crypto` and Rust read the same bytes. WebCrypto and Node wrote them. Rust writing
was not tested. The product needs shared fixtures that all three suites check. Passphrases must be
NFKC-normalised everywhere, which Rust does not do by itself.

### 6.7 Plaintext copies we already make

| Copy | With E2EE |
|---|---|
| Firestore IndexedDB cache (`src/firebase.ts:167`) | Holds ciphertext, with no change |
| Unsent queue `firemd-collab` (`src/lib/collab/pendingQueue.ts`) | Holds the **whole document in plaintext**. Must be sealed with the CK |
| Guest workspace and draft (`localStorage`) | Stays plaintext: there is no account or key yet. Encrypted when migrated into an encrypted folder |
| Export (`src/lib/export.ts`), `vault pull`, desktop folder | Plaintext on purpose: that is the feature. Decrypts on the client |
| Import | Encrypts before the first write |
| PITR and daily backup, 7 days each (`README.md:374-375`) | Keep the old plaintext for that long after a conversion (§8.2) |
| Older layouts: inline `markdown`, `collab/state`, `users/{uid}/notes` | Must be deleted when a note is converted |

### 6.8 What must stay in the clear

See §7.

### 6.9 Existing notes

See §8.2.

## 7. What stays readable by the operator, and why

**For an encrypted note:**

| Data | Why | What it reveals |
|---|---|---|
| `ownerId`, `memberIds`, `roles`, `access` | Rules and the proxy evaluate them | Who works with whom |
| `folderId`, `aclSource`, `parentId` | Inherited ACL and tree | The shape of the workspace, without names |
| `createdAt`, `updatedAt`, `version` | Sort and conflict detection | When, and how often, someone writes |
| `markdownBytes`, block size, `kind` | Storage quota and rendering | Approximate length |
| Block timing, `clientId`, presence | Realtime transport | Typing rhythm and who is online. Never the text |

**For every account, encrypted or not:**

| Data | Why |
|---|---|
| `credits`, `ledger` (carries `noteId`), `allowance`, `usage`, `payments` | Billing has to be computed and audited |
| `userIndex` with email, `profiles` with name, Firebase Auth | Sign-in and sharing by email |
| `agents` name, kind, last seen | The user's list of connected sessions |
| `analytics` events, 180 days | Fixed names and short props, except the next point |
| Cloud Run and Hosting request logs | IPs, note ids, times |

**Four exposures worth fixing whatever is decided about E2EE:**

1. **`userIndex` stores the email in plaintext** and any signed-in user, anonymous ones included, can
   `get` an entry by hashing an address they guess (`firestore.rules:509`). That confirms who has an
   account. Salting does not help, because every client would need the salt. Resolving addresses
   through a rate-limited proxy endpoint does.
2. **Error reports can carry note text.** `app_error` stores 100 characters of the exception message
   (`src/lib/errors.ts:84`), and engines quote the input: V8 says
   `Unexpected token 'M', "Marta leav"... is not valid JSON`.
3. **The desktop `opId` is a hash of the plaintext** (`desktop/src/proxy.rs:83-90`). It is sent to the
   server and lets it confirm a guess. Under E2EE it must derive from the ciphertext, which has to be
   kept for retries because each encryption gives different bytes.
4. **Nobody can tell today who read the notes.** Firestore Data Access logs are the cheap control for
   A1 and need no code. Whether they are on in production was not checked.

## 8. Rollout

### 8.1 Stages

| Stage | Ships | What the user sees |
|---|---|---|
| **0. Groundwork** | The fixes in §7; agents through the proxy (#17) | Nothing |
| **1. Library** | Envelope and keyring with shared fixtures in web, Node and Rust | Nothing |
| **2. Guards** | Rules and proxy accept the encrypted fields and refuse plaintext in encrypted notes. Old clients show "update to open this note" | Nothing |
| **3. Private encrypted folder** | Setup with passphrase and recovery key. New notes only, web only, no sharing. Behind a flag | "New encrypted folder", a lock icon, an unlock prompt per device |
| **4. Agents and desktop** | Grants by loopback handshake and by fingerprint | "Allow this device to read encrypted notes?" |
| **5. Sharing** | Grants to members, rotation on unshare, key-change warnings | Sharing works as before, plus a warning when a key changes |
| **6. Conversion** | "Encrypt this folder" for existing notes | A progress bar and the 7-day notice |

Encrypted folders are **opt-in and off by default**. Losing every key loses the data, and most users
have not asked for that trade. Public copy changes only at stage 3. Until then
`landing/index.html:404` and `README.md:18` stay true.

Features in flight need to know about this. Attachments (#22) must hash and encrypt blobs on the
client: naming files by a hash of their plaintext reveals which known file someone has. The realtime
channel (#54) must send the encrypted title. Backlinks (#23) must be computed on the client.

### 8.2 Existing notes

**New notes first. Then conversion per folder, started by the user. No silent re-encryption.**

- *Re-encrypt on read* is rejected. It turns opening a note into a write, races other clients, and
  leaves nobody sure which notes are encrypted.
- Converting a note rewrites the body, folds the log into an encrypted snapshot and deletes every
  older plaintext layout. It is resumable, one note at a time.
- **Plaintext survives up to 7 days in PITR and 7 in the daily backup.** The UI must say "fully
  encrypted from {date}", not "encrypted". Text we could read yesterday cannot be called secret from
  yesterday.
- **The way back** is the same tool in reverse, plus export. Export must work without a server.

## 9. Cost

**KMS**

| | Operations | Cost |
|---|---|---|
| E2EE | **0**. Keys never reach the server | $0 |
| CMEK | One check every 5 min, about 8,640 a month | About **$0.09/month in total**: $0.06 for the key, $0.03 for operations |
| a2, one KMS call per block | 3,000 blocks a day × 22 days = 66,000 a month | $0.20 per heavy user, more than their whole Firestore bill ($0.1175, `pricing.md` §5.1) |

Rates from [Cloud KMS pricing](https://cloud.google.com/kms/pricing): $0.000082192 per key-version
hour and $0.03 per 10,000 operations. The CMEK row assumes one billed operation per check, and
excludes audit logs and the one-off database move.

**Storage**, on six real Markdown files from this repo:

| | Size against plaintext |
|---|---|
| Body, base64, no gzip | 1.33× |
| **Body, gzip then encrypt** | **0.53× to 0.60×** |
| Yjs block of 120 B | 200 base64 characters against 160 (+25 %). Compaction removes them |

Encrypted bodies end up **smaller** than today's. Compressing first makes the size depend slightly on
the content. That matters only against someone who can both insert text into a note and watch its
stored size. Accepted, and noted.

**Client CPU**, headless Chromium 149 on an Intel Mac, median:

| Moment | Cost |
|---|---|
| **Typing: seal one block, every 600 ms** | **about 0.015 ms** (15.3 ms per 1,000) |
| Saving a 172 KB body | 6.3 ms, asynchronous |
| Opening a 172 KB body | 1.6 ms |
| Cold sidebar with 1,000 titles | 10 ms |
| Unlocking with the passphrase, once per device | 230 ms |

The typing path does not notice. A phone will be slower and was not measured. The unlock is the one
to check there.

**Prepaid meter**

- **Price per operation: unchanged.** A block is still 1 write and a body 3 (`OP_WRITES`).
- **Storage quota: measured on ciphertext**, so 100 MB holds more text than today, not less.
- **New writes are rare:** one per member per share, and one per remaining member per rotation.
- **Converting 500 notes is about 2,000 operations** (3 for each body, at least 1 to compact), within
  one day's free 6,000. Each block pruned adds a delete.
- **A subscription stays sellable.** E2EE adds no recurring cost, so whether it is free or paid is a
  product choice, not a cost one.

**The real cost is not infrastructure.** It is recovery support we cannot give, crypto to keep
identical in three runtimes, and every future feature having to work without the server reading
content. Server-side search, AI on the backend, email previews and web publishing are ruled out for
encrypted folders.

## 10. Decision

**Approved by the owner on 28 December 2026:** build opt-in encrypted folders, off by default.

#9 previously positioned the product as **not** end-to-end encrypted, on the grounds that rules and
agents need to see the content. This investigation showed that neither does: rules use only
structural metadata, and an agent can decrypt on the client. Stage 0 groundwork and stage 1+ follow
in §11.

## 11. Follow-up issues

Each lands alone. All except the first three wait for the decision above.

| # | Issue | Depends on | Size |
|---|---|---|---|
| F1 (#64) | Resolve collaborators through a rate-limited proxy endpoint and close `userIndex` reads | — | M |
| F2 (#65) | Stop error reports from carrying note text | — | S |
| F3 (#66) | Turn on Firestore Data Access audit logs and review project IAM | — | S |
| F4 (#67) | `fmd1` envelope and keyring library, with fixtures shared by web, Node and Rust | decision | M |
| F5 (#68) | Rules and proxy: accept encrypted fields, refuse plaintext in encrypted notes | F4 | M |
| F6 (#69) | Key setup, unlock and recovery in the web app | F4 | M |
| F7 (#70) | Private encrypted folder on the web, behind a flag | F5, F6 | L |
| F8 (#71) | Device grants for CLI, MCP and desktop | F7, #17 | L |
| F9 (#72) | Share encrypted folders: member grants, rotation, key-change warnings, links | F7 | L |
| F10 (#73) | Convert an existing folder to encrypted, and back | F7 | M |

## Appendix: a bug found on the way

Unrelated to encryption, reproduced by the spike. The proxy writes a `chars` field to
`notes/{id}/body/main` (`server/src/core.mjs:622`) that `validBody` in the rules does not allow
(`firestore.rules:269-270`). Once the proxy has saved a body, **any direct write to it is refused with
403**. That is how the CLI and MCP write today (`agent/core.mjs:324`), so they cannot edit a note last
saved from the web app. PR #53 avoids it by moving agents to the proxy.
