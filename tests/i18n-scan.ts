import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseAst } from 'vite'

/**
 * Literal scanner behind the i18n audit (`i18n-audit.test.ts`).
 *
 * It looks at every string a file can put in front of a person, instead of
 * looking for known phrases: a leak nobody has listed yet still fails. Code
 * comments and developer invariants stay out, by the rule in
 * `docs/i18n-migration.md` ("Explicitly out of scope").
 */

export interface Literal {
  text: string
  line: number
}

/**
 * Spanish function words and the nouns/verbs this product's copy leans on.
 * Words that also exist in English, or that are locale codes, are left out on
 * purpose (`no`, `es`, `en`, `error`, `me`), as is `se` (a compass point): Spanish sentences that use them
 * carry another word from this list, one from `es.ts`, or a diacritic.
 */
const SPANISH_WORDS = `el la los las un una unos unas del al que con por para sin su sus tu tus
   lo le les como cuando donde desde hasta entre sobre pero muy ya hay esta este esto estas
   estos ese esa ser son fue tiene tienen puede pueden podes pude pudo existe falta faltan espera
   nota notas carpeta carpetas cuenta cuentas agente agentes archivo archivos titulo nombre
   navegador ventana usuario clave permiso permisos cuota saldo nube texto cuerpo ruta pedido
   valor respuesta externo externa desconocido desconocida inesperado inesperada vacio vacia
   invalido invalida conectada conectado ningun ninguna todavia ultimo ultima cancelar guardar
   borrar crear abrir cerrar copiar elegir buscar entrar salir sincronizar sincroniza sincronizado
   conflicto lista listo`.split(/\s+/)

const SPANISH_DIACRITICS = /[áéíóúñ]/i

function wordsOf(text: string): string[] {
  return text.replace(/\{\w+\}/g, ' ').match(/\p{L}+/gu) ?? []
}

/** Every string value of a (possibly nested) catalogue. */
export function catalogueValues(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  return node && typeof node === 'object' ? Object.values(node).flatMap(catalogueValues) : []
}

/**
 * The Spanish catalogue is the best list of the Spanish this product speaks, and
 * it grows by itself: its words of four letters or more, minus the ones English
 * copy uses too. `shared` covers the overlap that never shows up in `english`.
 */
export function spanishVocabulary(spanish: string[], english: string[], shared: string[]): Set<string> {
  const lower = (texts: string[]) => texts.flatMap(wordsOf).map((word) => word.toLowerCase())
  const known = new Set([...lower(english), ...shared])
  const learned = lower(spanish).filter((word) => word.length >= 4 && !known.has(word))
  return new Set([...SPANISH_WORDS, ...learned])
}

/** The Spanish evidence found in a string; empty when it reads as English. */
export function spanishEvidence(text: string, vocabulary: Set<string>): string[] {
  return wordsOf(text)
    .filter((word) => SPANISH_DIACRITICS.test(word) || vocabulary.has(word.toLowerCase()))
    .concat(text.match(/[¿¡]/g) ?? [])
}

function lineAt(source: string, offset: number): number {
  return source.slice(0, offset).split('\n').length
}

// ---------------------------------------------------------------- JS / TS / JSX

interface Node {
  type: string
  start: number
  [key: string]: unknown
}

/** Strings, template chunks and JSX text of a JS/TS module, minus `console.*` calls. */
export function scriptLiterals(source: string, lang: 'js' | 'ts' | 'tsx' = 'js'): Literal[] {
  // A CLI entry point starts with a shebang; blank it so offsets stay put.
  const code = source.replace(/^#!.*/, (line) => ' '.repeat(line.length))
  const found: Literal[] = []
  const add = (node: Node, text: string) =>
    found.push({ text, line: lineAt(source, node.start) })

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (!value || typeof value !== 'object') return
    const node = value as Node
    if (node.type === 'CallExpression') {
      const callee = node.callee as Node & { object?: { name?: string } }
      if (callee.type === 'MemberExpression' && callee.object?.name === 'console') return
    }
    if (node.type === 'Literal' && typeof node.value === 'string') add(node, node.value)
    if (node.type === 'JSXText') add(node, String(node.value))
    if (node.type === 'TemplateElement') {
      add(node, (node.value as { cooked: string | null; raw: string }).cooked ?? '')
    }
    for (const [key, child] of Object.entries(node)) if (key !== 'type') visit(child)
  }
  visit(parseAst(code, { lang }))
  return found
}

// ------------------------------------------------------------------------- Rust

/** Macros and methods whose message is for the developer, never for the UI. */
const RUST_DEVELOPER_CALL = /(?:\.expect|\b(?:panic|unreachable|todo|e?println|(?:debug_)?assert\w*)!)\s*\(\s*$/

/** String literals of a Rust file, minus comments, developer messages and `#[cfg(test)] mod`. */
export function rustLiterals(source: string): Literal[] {
  const token =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|b?r(#*)"([\s\S]*?)"\1|b?"((?:\\[\s\S]|[^"\\])*)"|'(?:\\(?:u\{[^}]*\}|x..|.)|[^\\'])'/g
  const found: Array<Literal & { offset: number }> = []
  // Same length as `source`, with comments and literals blanked: only code is left.
  let code = ''
  let last = 0
  for (const match of source.matchAll(token)) {
    code += source.slice(last, match.index)
    const text = match[2] ?? match[3]
    if (text !== undefined && !RUST_DEVELOPER_CALL.test(code)) {
      found.push({ text, line: lineAt(source, match.index), offset: match.index })
    }
    code += ' '.repeat(match[0].length)
    last = match.index + match[0].length
  }
  code += source.slice(last)

  const tests: Array<[number, number]> = []
  for (const match of code.matchAll(/#\[cfg\(test\)\]\s*mod\s+\w+\s*\{/g)) {
    let end = match.index + match[0].length
    for (let depth = 1; depth > 0 && end < code.length; end++) {
      if (code[end] === '{') depth++
      if (code[end] === '}') depth--
    }
    tests.push([match.index, end])
  }
  return found
    .filter(({ offset }) => !tests.some(([from, to]) => offset >= from && offset < to))
    .map(({ text, line }) => ({ text, line }))
}

// ------------------------------------------------------------- HTML, text, files

/** Text, attribute values and inline scripts of a page, line by line. */
export function htmlLiterals(source: string): Literal[] {
  const blank = (match: string) => match.replace(/[^\n]/g, ' ')
  const markup = source
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<style\b[\s\S]*?<\/style>/gi, blank)
  return markup.split('\n').map((text, index) => ({ text, line: index + 1 }))
}

/** Every `lang="…"` declared in a string that is not English. */
export function foreignLang(text: string): string[] {
  return [...text.matchAll(/<html\b[^>]*\blang=\\?["']([^"'\\]*)/gi)]
    .map((match) => match[1])
    .filter((lang) => !/^en\b/i.test(lang) && !lang.startsWith('{'))
}

export function literalsOf(file: string, source: string): Literal[] {
  if (file.endsWith('.rs')) return rustLiterals(source)
  if (file.endsWith('.tsx')) return scriptLiterals(source, 'tsx')
  if (file.endsWith('.ts')) return scriptLiterals(source, 'ts')
  if (/\.m?js$/.test(file)) return scriptLiterals(source)
  if (file.endsWith('.html')) return htmlLiterals(source)
  // Markdown, plain text, JSON: all of it is read by someone.
  return source.split('\n').map((text, index) => ({ text, line: index + 1 }))
}

/** `file:line: text [evidence]` for every Spanish string in a file. */
export function spanishLeaks(
  file: string,
  source: string,
  vocabulary: Set<string>,
  allowed: string[] = []
): string[] {
  return literalsOf(file, source).flatMap(({ text, line }) => {
    const rest = allowed.reduce((acc, item) => acc.replaceAll(item, ' '), text)
    const evidence = [
      ...spanishEvidence(rest, vocabulary),
      ...foreignLang(rest).map((lang) => `lang="${lang}"`),
    ]
    if (evidence.length === 0) return []
    return [`${file}:${line}: ${text.trim().slice(0, 100)} [${evidence.join(', ')}]`]
  })
}

/** Files under `dir` (relative to `root`) with one of the extensions. */
export function filesUnder(root: string, dir: string, extensions: string[]): string[] {
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext)))
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .sort()
}
