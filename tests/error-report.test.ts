import { describe, expect, it } from 'vitest'
import { createErrorBudget, describeError, isPermissionError, MAX_ERROR_REPORTS } from '../src/lib/errors'

describe('describeError', () => {
  it('keeps name, kind, and source location while dropping unknown messages', () => {
    const err = new TypeError('x is not a function')
    err.stack = 'TypeError: x is not a function\n    at render (https://example.com/assets/index-abc.js?v=1:42:17)'
    expect(describeError('render', err)).toEqual({
      kind: 'render',
      name: 'TypeError',
      message: '',
      location: 'index-abc.js:42:17',
    })
  })

  it('drops note text quoted by JSON.parse errors', () => {
    const secret = 'Marta leaves the keys under the mat'
    let caught: unknown
    try {
      JSON.parse(secret)
    } catch (err) {
      caught = err
    }
    const report = describeError('global', caught)
    expect(report.kind).toBe('global')
    expect(report.name).toBe('SyntaxError')
    expect(report.message).toBe('')
    expect(JSON.stringify(report)).not.toContain('Marta')
    expect(JSON.stringify(report)).not.toContain(secret)
  })

  it('keeps messages that are on the allow list', () => {
    expect(describeError('promise', new Error('Missing or insufficient permissions.')).message).toBe(
      'Missing or insufficient permissions.'
    )
    expect(describeError('global', 'Script error.').message).toBe('Script error.')
  })

  it('survives a thrown string, which has no name or stack', () => {
    expect(describeError('global', 'boom')).toEqual({
      kind: 'global',
      name: 'Error',
      message: '',
      location: '',
    })
  })

  it('survives a thrown object and nullish values, which are not Errors at all', () => {
    expect(describeError('promise', { code: 'E_NETWORK' }).message).toBe('')
    expect(describeError('global', null).message).toBe('')
    expect(describeError('global', undefined).message).toBe('')
  })

  it('extracts Firefox/Safari stack locations without path or query string', () => {
    const err = new Error('private note snippet')
    err.stack = 'saveNote@https://example.com/src/notes.js?cache=9#top:12:34\n'
    const report = describeError('render', err)
    expect(report.message).toBe('')
    expect(report.location).toBe('notes.js:12:34')
  })

  it('keeps the error name even when the message is empty', () => {
    const err = new Error('')
    err.stack = ''
    expect(describeError('render', err)).toEqual({
      kind: 'render',
      name: 'Error',
      message: '',
      location: '',
    })
  })
})

describe('createErrorBudget', () => {
  it('allows a bounded number of reports so a render loop cannot flood Firestore', () => {
    const budget = createErrorBudget()
    const taken = Array.from({ length: MAX_ERROR_REPORTS + 3 }, () => budget.take())
    expect(taken.filter(Boolean)).toHaveLength(MAX_ERROR_REPORTS)
    expect(taken.slice(MAX_ERROR_REPORTS).every((ok) => ok === false)).toBe(true)
  })

  it('respects an explicit limit', () => {
    const budget = createErrorBudget(2)
    expect([budget.take(), budget.take(), budget.take()]).toEqual([true, true, false])
  })
})

/**
 * The rules refuse a read on a note that no longer exists (`resource != null`
 * fails), so a note deleted from another device reaches the pane as
 * "Missing or insufficient permissions." — a sentence about the server shown
 * where the person needs to know the page is gone.
 */
describe('isPermissionError', () => {
  it('recognises the message Firestore sends for a denied or missing document', () => {
    expect(isPermissionError('Missing or insufficient permissions.')).toBe(true)
    expect(isPermissionError('PERMISSION_DENIED: Missing or insufficient permissions.')).toBe(true)
  })

  it('leaves every other failure alone', () => {
    expect(isPermissionError('unavailable')).toBe(false)
    expect(isPermissionError('Failed to get document because the client is offline.')).toBe(false)
  })
})
