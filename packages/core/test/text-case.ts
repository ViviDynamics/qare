/**
 * One set of assertText cases every driver is held to (#536): the visible
 * texts of a page, the planned text, and what the assertion comes to. The
 * browser and Electron driver tests each run every case, so the two drivers
 * are shown to agree on the same inputs.
 */
export interface TextCase {
  name: string
  shown: string[]
  text: string
  holds: boolean
  /** For a case that fails: what its reason says the page shows instead, if anything. */
  instead?: string
}

export const TEXT_CASES: readonly TextCase[] = [
  { name: 'the text as written in a cell holds', shown: ['Export 7', 'Ready', '4 tasks'], text: 'Ready', holds: true },
  { name: 'the text as part of a longer one holds', shown: ['Ready to download'], text: 'Ready', holds: true },
  { name: 'runs of white space are normalized', shown: ['Ready\n   to download'], text: 'Ready to download', holds: true },
  {
    name: 'the same word lowercase in a sentence does not hold, and is named',
    shown: ['Queued', 'We email you a link when it is ready.'],
    text: 'Ready',
    holds: false,
    instead: 'the page shows it only in another letter case, "ready" in "We email you a link when it is ready."',
  },
  {
    name: 'the text in upper case does not hold, and is named',
    shown: ['READY TO DOWNLOAD'],
    text: 'Ready to',
    holds: false,
    instead: 'the page shows it only in another letter case, "READY TO" in "READY TO DOWNLOAD"',
  },
  { name: 'a text in no letter case at all fails plainly', shown: ['Queued'], text: 'Ready', holds: false },
]

/** The reason a driver gives for a case that fails, after its own words for where it looked. */
export function failureOf(textCase: TextCase, where: string): string {
  return `assert failed: the text ${JSON.stringify(textCase.text)} is not visible${where}${textCase.instead === undefined ? '' : `: ${textCase.instead}`}`
}
