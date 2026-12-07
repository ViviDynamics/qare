/**
 * How a captured stream that is partly binary is saved (#524).
 *
 * A check's stream that holds bytes that are not text cannot be saved as it
 * came: the evidence sweep refuses a file it cannot read (#470). Replacing
 * the whole stream with a note keeps the sweep going, but it also loses the
 * readable lines around the bytes, such as a test runner's per-test results.
 * So a stream is cut into its text and its binary spans: the text is kept as
 * it came, each binary span is replaced by a note giving its byte count, and
 * only a stream that is all or mostly binary is replaced whole.
 */

/**
 * A run of text shorter than this many bytes, between two binary bytes, is
 * taken as part of the binary around it. Random bytes are text about two
 * times in five (printable ASCII and the common line controls), so binary
 * data is full of short runs that only look like text; a run of sixteen
 * happens by chance about once in five million positions. A line a person
 * would read between two binary spans is longer than that.
 */
export const MIN_KEPT_TEXT_BYTES = 16

/**
 * A stream whose binary spans make up more than this share of its bytes is
 * mostly binary, and is replaced whole: what text it holds is then little
 * more than the strings inside a binary file, not output written for a
 * reader.
 */
export const MOSTLY_BINARY_SHARE = 0.5

export type StreamPiece = { kind: 'text'; text: string } | { kind: 'binary'; bytes: number }

/**
 * Control characters that text output uses: backspace, tab, the line ends,
 * vertical tab, form feed, and escape (which starts a terminal colour code).
 * Every other C0 control, and DEL, is binary.
 */
const TEXT_CONTROLS = new Set([0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1b])

/**
 * The length of the text character at `at`, or 0 when the byte there starts
 * no text character: a NUL or another control a text stream does not use,
 * bytes that are not valid UTF-8, a C1 control, or U+FFFD, the character a
 * decoder writes for bytes it could not read (a test runner that passes on
 * what a child process wrote does this), which marks binary that was already
 * mangled once.
 */
function textCharLength(bytes: Buffer, at: number): number {
  const first = bytes[at] as number
  if (first < 0x80) return first === 0x7f || (first < 0x20 && !TEXT_CONTROLS.has(first)) ? 0 : 1
  let length: number
  let low = 0x80
  let high = 0xbf
  if (first >= 0xc2 && first <= 0xdf) length = 2
  else if (first >= 0xe0 && first <= 0xef) {
    length = 3
    if (first === 0xe0) low = 0xa0
    if (first === 0xed) high = 0x9f
  } else if (first >= 0xf0 && first <= 0xf4) {
    length = 4
    if (first === 0xf0) low = 0x90
    if (first === 0xf4) high = 0x8f
  } else return 0
  if (at + length > bytes.length) return 0
  for (let i = 1; i < length; i += 1) {
    const next = bytes[at + i] as number
    const min = i === 1 ? low : 0x80
    const max = i === 1 ? high : 0xbf
    if (next < min || next > max) return 0
  }
  if (length === 2 && first === 0xc2 && (bytes[at + 1] as number) <= 0x9f) return 0
  if (length === 3 && first === 0xef && bytes[at + 1] === 0xbf && bytes[at + 2] === 0xbd) return 0
  return length
}

/**
 * The stream cut into text and binary spans, in order. Adjacent spans of one
 * kind are joined, and a short run of text between two binary spans is part
 * of the binary (see MIN_KEPT_TEXT_BYTES). Text at the start or the end of
 * the stream is kept whatever its length: it is not surrounded by binary.
 */
export function splitBinary(bytes: Buffer): StreamPiece[] {
  const runs: { text: boolean; start: number; end: number }[] = []
  let at = 0
  while (at < bytes.length) {
    const length = textCharLength(bytes, at)
    const text = length > 0
    const step = text ? length : 1
    const last = runs[runs.length - 1]
    if (last !== undefined && last.text === text) last.end = at + step
    else runs.push({ text, start: at, end: at + step })
    at += step
  }
  const merged: { text: boolean; start: number; end: number }[] = []
  runs.forEach((run, index) => {
    const between = index > 0 && index < runs.length - 1
    const text = run.text && !(between && run.end - run.start < MIN_KEPT_TEXT_BYTES)
    const last = merged[merged.length - 1]
    if (last !== undefined && last.text === text) last.end = run.end
    else merged.push({ text, start: run.start, end: run.end })
  })
  return merged.map((run) =>
    run.text ? { kind: 'text', text: bytes.subarray(run.start, run.end).toString('utf8') } : { kind: 'binary', bytes: run.end - run.start },
  )
}

/** The bytes of a stream's binary spans. */
export function binaryBytes(pieces: readonly StreamPiece[]): number {
  return pieces.reduce((sum, piece) => sum + (piece.kind === 'binary' ? piece.bytes : 0), 0)
}

/**
 * Whether a stream is all or mostly binary, and so is replaced whole: more
 * than MOSTLY_BINARY_SHARE of its bytes are binary, or the text it keeps is
 * only white space.
 */
export function mostlyBinary(pieces: readonly StreamPiece[], total: number): boolean {
  if (binaryBytes(pieces) > total * MOSTLY_BINARY_SHARE) return true
  return pieces.every((piece) => piece.kind === 'binary' || piece.text.trim() === '')
}

/** The note that stands in for one binary span. */
export function binarySpanNote(bytes: number): string {
  return `[binary output: ${bytes} bytes that are not text stood here]`
}

/**
 * The pieces as they are saved: text as it came, and each binary span as its
 * note. A note is followed by a line end unless the text after it starts
 * with one, so the line that follows a span starts its own line, as a test
 * runner's result line did before the bytes were written in front of it.
 */
export function renderPieces(pieces: readonly StreamPiece[]): string {
  return pieces
    .map((piece, index) => {
      if (piece.kind === 'text') return piece.text
      const next = pieces[index + 1]
      const lineEnd = next !== undefined && next.kind === 'text' && /^[\r\n]/.test(next.text) ? '' : '\n'
      return `${binarySpanNote(piece.bytes)}${lineEnd}`
    })
    .join('')
}
