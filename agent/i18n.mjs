// Minimal, zero-dependency i18n catalogue and runtime for the FireMD CLI and MCP server.
//
// English is the source of truth and the enforced default. A headless server
// (MCP) or CLI without `FIREMD_LANG` set always reports in English, never in
// the developer's local language, so tool descriptions and output contracts
// stay deterministic.
//
// Adding a language later:
//   1. Add its flat key map to `CATALOGUES` (same keys and `{placeholders}` as `en`).
//   2. Add its BCP 47 tag to `LOCALE_TAGS`.
//   3. `FIREMD_LANG=<locale>` selects it.

export const DEFAULT_LOCALE = 'en'

export const LOCALE_TAGS = {
  en: 'en-US',
}

export const CATALOGUES = {
  en: {
    'cli.help': `firemd - FireMD notes from the terminal (with agent permissions)

  login                                     sign in with your site account
  login --headless [--owner <uid>]          pair without a browser via fingerprint
  login --agent [--headless --owner <uid>]  create an anonymous agent instead
  whoami                                    who am I (email, agent, uid)
  agents                                    agents connected to this account
  name <name>                               rename this agent
  logout                                    revoke and delete credentials
  ls [--folder <f|root>] [--limit n]         id\\ttitle\\tdate\\tfolder
  folders                                   id\\tname
  mkdir <name> [--parent <folder>]          create a folder (prints short id)
  cat <id> [--max-bytes n] [--etag]          raw markdown
  find <text> [--tag t] [--limit n]         id:line: text
  tags                                      tag\\tnotes
  vault pull [--dir path] [--prune]         cloud -> .md files (prune removes deleted)
  vault push [--dir path]                   .md files -> cloud (etag: never overwrites)
  patch <id> [--etag e] [--find a --replace b]... [--all]
  append <id> [--text t]                     append at the end (or stdin)
  new --folder f --title t [--body t]
  rename <id> <title>                       change the title
  mv <id> <folder|root>                     move the note to a folder
  rm <id>

ids: 8 characters (unique prefix is enough). Plain text output, never JSON.
Signing in with your account acts as you: you see your folders with your permissions.
login --agent creates a separate anonymous account that only sees what the owner
shares as a folder member ("Viewer" or "Editor" role).
env: FIREMD_API_KEY, FIREMD_PROJECT, FIREMD_PROXY_URL, FIREMD_ID_TOKEN (tests), FIREMD_SITE, FIREMD_LANG`,
    'cli.login.agentPaired': 'Paste the code in the app: account menu -> "AI agents", pick folder and role.',
    'cli.login.headlessPublished': 'Verify this fingerprint in FireMD (Settings -> AI agents -> Pending devices):',
    'cli.login.headlessFingerprintLabel': 'fingerprint',
    'cli.login.headlessDeviceLabel': 'device',
    'cli.login.headlessApproved': 'ok grant accepted ({slot}) stored in {storage}',
    'cli.login.headlessWaiting': 'waiting for approval...',
    'cli.login.headlessMissingOwner': 'headless pairing for an anonymous agent requires --owner <ownerUid>',
    'cli.login.agentLabel': 'agent',
    'cli.login.codeLabel': 'code',
    'cli.whoami.notLoggedIn': 'not signed in: run `firemd login`',
    'cli.name.usage': 'usage: firemd name "Ana\'s MacBook"',
    'cli.name.notRegistered': 'this session is not registered: run `firemd login`',
    'cli.quota.exhausted': 'Free agent quota exhausted ({limit}/day). Add credits in FireMD to continue using the CLI.',
    'cli.vault.usage': 'usage: firemd vault pull|push [--dir path]',
    'cli.vault.pulled': 'ok {written} notes in {dir}{pruned}',
    'cli.vault.prunedSuffix': ', {count} deleted',
    'cli.vault.attachmentsPulled': 'ok {count} attachments',
    'cli.vault.attachmentConflict': 'conflict {file}: local unsynced changes and a different cloud version; left untouched',
    'cli.vault.attachmentsUploaded': 'ok {count} attachments uploaded',
    'cli.vault.pruneSkipped': 'warning: 200 or more notes found, so `--prune` deleted nothing. Retry once the vault is below that limit.',
    'cli.vault.pushed': 'ok {updated} updated, {created} created, {unchanged} unchanged',
    'cli.vault.conflict': 'conflict {file} -> {conflict}',
    'cli.vault.error': 'warning {error}',
    'cli.vault.createFromApp': '{file}: create the note from the app (the agent cannot create loose notes)',
    'cli.unknownCommand': 'unknown command: {command}',
    'cli.forbidden': 'the agent does not have permission for this (check its role in the app)',
    'mcp.tools.notes_list': 'List notes: id, title, date, folder (TSV). No content.',
    'mcp.tools.notes_read': 'Return raw markdown for a note. First line: #etag.',
    'mcp.tools.notes_patch': 'Replace exact substrings (once each). Returns only the delta.',
    'mcp.tools.notes_append': 'Append text to the end of a note.',
    'mcp.tools.notes_search': 'Search text in notes: id:line: text.',
    'mcp.tools.notes_create': 'Create a note inside a folder. Returns short id.',
    'mcp.tools.notes_delete': 'Delete a note (owner only). Returns ok and short id.',
    'mcp.tools.notes_rename': 'Change the title of a note.',
    'mcp.tools.notes_move': 'Move a note to a folder, or to root with folder: "root".',
    'mcp.tools.tags_list': 'Tags with note count: tag\\tnotes.',
    'mcp.tools.folders_list': 'List folders: id and name.',
    'mcp.tools.folders_create': 'Create a folder (optional: parent). Returns short id.',
    'mcp.empty.notes': '(no notes)',
    'mcp.empty.results': '(no results)',
    'mcp.empty.tags': '(no tags)',
    'mcp.empty.folders': '(no folders)',
    'mcp.error.unknownTool': 'unknown tool: {name}',
    'mcp.error.unsupportedMethod': 'unsupported method: {method}',
    'mcp.quota.exhausted': 'Free agent quota exhausted ({limit}/day). Add credits in FireMD to continue.',
    'agents.emptyName': 'name cannot be empty',
    'agents.nameTooLong': 'name cannot exceed {max} characters',
    'agents.noIdentity': 'could not determine identity',
    'agents.missingAgent': 'missing agent reference',
    'agents.ambiguousAgent': '"{needle}" matches {count} agents',
    'agents.notFound': 'agent not found: {needle}',
    'core.missingNoteId': 'missing note id',
    'core.notFound': 'not found: {label} {ref}',
    'core.noteInTrash': 'note {ref} is in Trash: restore it in the app first',
    'core.ambiguous': 'ambiguous {label} {ref}: {matches}',
    'core.ambiguousFolder': 'ambiguous folder: {ref}',
    'core.untitled': 'Untitled',
    'core.defaultFolderName': 'Folder',
    'core.canvasNotJson': 'a canvas has to be valid JSON',
    'core.canvasNotJsonCanvas': 'a canvas has to be a JSON Canvas object',
    'core.canvasNodesNotList': '"nodes" has to be a list',
    'core.canvasEdgesNotList': '"edges" has to be a list',
    'core.noEdits': 'no edits',
    'core.editOnCanvas': 'that note is a canvas: edit it in the app, or pull it with `vault pull`, change it and push it with `vault push`',
    'core.editWithoutFind': 'edit without "find"',
    'core.textNotFound': 'not found: {text}',
    'core.noteChanged': 'the note changed while you were editing (retry with a new etag)',
    'core.pushWholeCanvas': 'that note is a canvas: send the whole .canvas (vault push does it for you)',
    'core.canvasTooBig': 'the canvas exceeds 600 KB',
    'core.noteTooBig': 'the note exceeds 250 KB',
    'core.canvasNoAppend': 'cannot append text to a canvas',
    'core.titleTooLong': 'the title cannot exceed {max} characters',
    'core.folderNameTooLong': 'the folder name cannot exceed {max} characters',
    'core.staleEtag': 'stale etag (current {etag})',
    'core.rateLimited': 'limit of {limit} operations per minute; retry in {seconds} s',
    'core.requestBudgetExhausted': 'request budget of {limit} exhausted; raise FIREMD_REQUEST_BUDGET if the operation is legitimate',
    'core.missingFolder': 'missing folder',
    'core.missingFolderName': 'missing folder name',
    'core.folderNotFound': 'folder not found: {ref}',
    'core.missingFolderOrRoot': 'missing folder (or "root")',
    'core.missingTitle': 'missing new title',
    'core.missingText': 'missing text',
    'core.missingFolderFlag': 'missing --folder: agents can only create inside folders',
    'core.missingQuery': 'missing search query',
    'core.ambiguousFind': '"find" appears more than once: {sample} (add context)',
    'auth.missingApiKey': 'missing FIREMD_API_KEY (or set it in the repo .env)',
    'auth.noCredentials': 'not signed in',
    'auth.externalToken': '(external token)',
    'auth.openBrowserFailed': 'could not open the browser; open this address:\n{url}\n',
    'auth.openBrowserManual': 'open this address in the browser:\n{url}\n',
    'auth.browserDone': 'Done. Return to the terminal.',
    'auth.noBrowserConfirmation': 'no browser confirmation after {seconds}s',
    'proxy.storageOver': 'Storage full (100 MB). Delete notes in FireMD to free up space.',
    'proxy.payExhausted': 'Out of FireMD credits. Top up at https://firemd.app to keep using the CLI/MCP.',
    'proxy.quotaExhausted': 'Free agent quota exhausted ({limit}/day). Add credits in FireMD to keep using the CLI/MCP (resets at 00:00 UTC).',
    'proxy.noteNotFound': 'note not found',
  },
}

/**
 * Resolves a requested locale tag (e.g. from `FIREMD_LANG` or `Intl`) onto a
 * catalogue that exists. Unset, empty, or unknown values always fall back to
 * `DEFAULT_LOCALE` (`'en'`), never to the developer's local language.
 */
export function resolveLocale(requested) {
  if (typeof requested !== 'string') return DEFAULT_LOCALE
  const normalized = requested.trim().toLowerCase()
  if (!normalized) return DEFAULT_LOCALE
  if (normalized in CATALOGUES) return normalized
  const base = normalized.split(/[-_]/)[0]
  if (base in CATALOGUES) return base
  return DEFAULT_LOCALE
}

export function currentLocale(env = process.env) {
  return resolveLocale(env?.FIREMD_LANG)
}

export function localeTag(env = process.env) {
  return LOCALE_TAGS[currentLocale(env)] ?? LOCALE_TAGS[DEFAULT_LOCALE]
}

export function t(key, params, locale = currentLocale()) {
  const catalogue = CATALOGUES[locale] ?? CATALOGUES[DEFAULT_LOCALE]
  const template = catalogue[key] ?? CATALOGUES[DEFAULT_LOCALE][key]
  if (typeof template !== 'string') {
    throw new Error(`agent i18n: missing key "${key}"`)
  }
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    name in params ? String(params[name]) : match
  )
}
