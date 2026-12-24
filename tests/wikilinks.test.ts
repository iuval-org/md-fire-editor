import { describe, expect, it } from 'vitest'
import {
  extractWikilinks,
  findBacklinks,
  getAutocompleteTrigger,
  getTagTrigger,
  getWikilinkTrigger,
  normalizeLinkTitle,
  parseWikilinkTarget,
  resolveWikilink,
} from '../src/lib/wikilinks'

describe('wikilinks parsing', () => {
  it('parses target, heading, and alias', () => {
    expect(parseWikilinkTarget('Roadmap')).toEqual({
      target: 'Roadmap',
      heading: undefined,
      alias: undefined,
      raw: 'Roadmap',
    })
    expect(parseWikilinkTarget('Roadmap#Q1|Next quarter')).toEqual({
      target: 'Roadmap',
      heading: 'Q1',
      alias: 'Next quarter',
      raw: 'Roadmap#Q1|Next quarter',
    })
  })

  it('normalizes titles case-insensitively and strips .md', () => {
    expect(normalizeLinkTitle('  Project   Plan.MD ')).toBe('project plan')
  })

  it('extracts unique wikilinks while ignoring code blocks, inline code, and embeds', () => {
    const md = [
      'See [[Alpha]] and [[alpha|alias]] and [[Beta#Intro]].',
      'Embed ![[image.png]] should be ignored.',
      'Inline `[[IgnoredInline]]` should be ignored.',
      '```',
      '[[IgnoredFenced]]',
      '```',
    ].join('\n')

    expect(extractWikilinks(md)).toEqual(['Alpha', 'Beta'])
  })

  it('resolves wikilinks to active (non-trashed) notes only', () => {
    const notes = [
      { id: '1', title: 'Trashed Note', deletedAt: { seconds: 100 } },
      { id: '2', title: 'Active Note' },
    ]
    expect(resolveWikilink('active note', notes)?.id).toBe('2')
    expect(resolveWikilink('Active Note.md|Display', notes)?.id).toBe('2')
    expect(resolveWikilink('Trashed Note', notes)).toBeNull()
    expect(resolveWikilink('Missing Note', notes)).toBeNull()
  })
})

describe('backlinks', () => {
  it('finds active notes that link to the active note', () => {
    const notes = [
      { id: 'a', title: 'Target' },
      { id: 'b', title: 'Source B' },
      { id: 'c', title: 'Source A' },
      { id: 'd', title: 'Trashed Source', deletedAt: { seconds: 10 } },
    ]
    const bodies = new Map([
      ['a', 'Self link [[Target]]'],
      ['b', 'Links to [[target|the target]]'],
      ['c', 'Mentions [[Target#Details]]'],
      ['d', 'Links to [[Target]]'],
    ])

    const links = new Map(Array.from(bodies, ([id, body]) => [id, extractWikilinks(body)]))

    expect(findBacklinks('Target', notes, links, 'a')).toEqual([
      { id: 'c', title: 'Source A' },
      { id: 'b', title: 'Source B' },
    ])
  })
})

describe('autocomplete triggers', () => {
  it('detects [[wikilink trigger and ignores closed or embed links', () => {
    expect(getWikilinkTrigger('See [[Ro')).toEqual({
      kind: 'wikilink',
      query: 'Ro',
      replaceLength: 4,
    })
    expect(getWikilinkTrigger('See [[')).toEqual({
      kind: 'wikilink',
      query: '',
      replaceLength: 2,
    })
    expect(getWikilinkTrigger('Done [[Roadmap]] text')).toBeNull()
    expect(getWikilinkTrigger('Embed ![[img')).toBeNull()
  })

  it('detects #tag trigger after boundary characters', () => {
    expect(getTagTrigger('work #cl')).toEqual({
      kind: 'tag',
      query: 'cl',
      replaceLength: 3,
    })
    expect(getTagTrigger('#')).toEqual({
      kind: 'tag',
      query: '',
      replaceLength: 1,
    })
    expect(getTagTrigger('https://example.com#section')).toBeNull()
  })

  it('prefers [[wikilink trigger over #tag when inside a wikilink heading', () => {
    expect(getAutocompleteTrigger('See [[Note#sec')).toEqual({
      kind: 'wikilink',
      query: 'Note#sec',
      replaceLength: 10,
    })
  })
})
