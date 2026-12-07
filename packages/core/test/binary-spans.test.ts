import { expect, test } from 'vitest'
import { MIN_KEPT_TEXT_BYTES, binarySpanNote, mostlyBinary, renderPieces, splitBinary } from '../src/binary-output.js'

// #524: a stream that is partly binary keeps its text lines, and only its
// binary spans are replaced, each by a note that gives its byte count.

const bytes = (...parts: (string | number[])[]): Buffer =>
  Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part))))

test('text lines around binary bytes are kept, and the bytes between them are one span with their count (#524)', () => {
  const pieces = splitBinary(bytes('ok 1 - first test\n', [0, 1, 2, 0xff, 0], '\nok 2 - second test\n'))

  expect(pieces).toEqual([
    { kind: 'text', text: 'ok 1 - first test\n' },
    { kind: 'binary', bytes: 5 },
    { kind: 'text', text: '\nok 2 - second test\n' },
  ])
  expect(renderPieces(pieces)).toBe(`ok 1 - first test\n${binarySpanNote(5)}\nok 2 - second test\n`)
})

test('a short run of text between binary bytes is part of the span, and the span counts its bytes too (#524)', () => {
  const short = 'x'.repeat(MIN_KEPT_TEXT_BYTES - 1)
  const pieces = splitBinary(bytes('start line\n', [0, 0], short, [0x1f, 0], '\nend line\n'))

  expect(pieces).toEqual([
    { kind: 'text', text: 'start line\n' },
    { kind: 'binary', bytes: 2 + short.length + 2 },
    { kind: 'text', text: '\nend line\n' },
  ])
})

test('a run of text as long as the bound, between binary bytes, is kept with a note on each side (#524)', () => {
  const kept = 'y'.repeat(MIN_KEPT_TEXT_BYTES)
  expect(splitBinary(bytes('a\n', [0], kept, [0, 0], 'b\n'))).toEqual([
    { kind: 'text', text: 'a\n' },
    { kind: 'binary', bytes: 1 },
    { kind: 'text', text: kept },
    { kind: 'binary', bytes: 2 },
    { kind: 'text', text: 'b\n' },
  ])
})

test('bytes that are not valid UTF-8 are binary, counted as the bytes they were, not as their decoding (#524)', () => {
  // 0xc3 0x28 is a broken two-byte sequence; 0xe2 0x82 is a cut three-byte one.
  expect(splitBinary(bytes('before\n', [0xc3, 0x28, 0x80, 0xe2, 0x82], '\nafter\n'))).toEqual([
    { kind: 'text', text: 'before\n' },
    { kind: 'binary', bytes: 5 },
    { kind: 'text', text: '\nafter\n' },
  ])
})

test('the replacement character a decoder wrote for unreadable bytes is binary, and so are C1 controls (#524)', () => {
  expect(splitBinary(bytes('one\n', [0], '��\u0085', [0], '\ntwo\n'))).toEqual([
    { kind: 'text', text: 'one\n' },
    { kind: 'binary', bytes: 1 + 3 + 3 + 2 + 1 },
    { kind: 'text', text: '\ntwo\n' },
  ])
})

test('tabs, line ends, colour codes and characters outside ASCII are text (#524)', () => {
  const text = '\u001b[32m✔ passes\u001b[39m\tcafé 日本 🎉\r\n'
  expect(splitBinary(bytes(text, [0], '\n'))).toEqual([
    { kind: 'text', text },
    { kind: 'binary', bytes: 1 },
    { kind: 'text', text: '\n' },
  ])
})

test('text at the start or the end of a stream is kept however short it is (#524)', () => {
  expect(splitBinary(bytes('#', [0, 0, 0], 'ok'))).toEqual([
    { kind: 'text', text: '#' },
    { kind: 'binary', bytes: 3 },
    { kind: 'text', text: 'ok' },
  ])
})

test('a note is followed by a line end unless the text after it starts with one, so a result line written after the bytes starts its own line (#524)', () => {
  expect(renderPieces(splitBinary(bytes('# ', [0, 0], 'ok 2 - the new test\n')))).toBe(`# ${binarySpanNote(2)}\nok 2 - the new test\n`)
  expect(renderPieces(splitBinary(bytes('last line\n', [0, 0])))).toBe(`last line\n${binarySpanNote(2)}\n`)
})

test('a stream more than half binary, or whose text is only white space, is mostly binary (#524)', () => {
  const half = bytes('t'.repeat(10), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  expect(mostlyBinary(splitBinary(half), half.length)).toBe(false)
  const more = bytes('t'.repeat(10), Array.from({ length: 11 }, () => 0))
  expect(mostlyBinary(splitBinary(more), more.length)).toBe(true)
  const blank = bytes('\n\n', [0], '   \n')
  expect(mostlyBinary(splitBinary(blank), blank.length)).toBe(true)
})
