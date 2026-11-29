import { expect, test } from 'vitest'
import { criteriaFromIssue, criteriaFromIssues, IssueCriteriaError } from '../src/index.js'

// #456: qare read criteria only under a Markdown heading, as - or * items.
// scrutare#157 used a bold label and qare's own issues a bold label with a
// numbered list, so their runs ended green with nothing checked.

const texts = (body: string): string[] => criteriaFromIssue(body).map((criterion) => criterion.text)

test('a bold label starts the section, as qare\'s own issues write it, and numbered items are criteria (#456)', () => {
  const body = [
    'Found onboarding a pilot.',
    '',
    '**Problem.** The run said nothing.',
    '',
    '**Acceptance criteria**',
    '1. The run says what it did.',
    '2) The summary names it.',
    '',
  ].join('\n')

  expect(texts(body)).toEqual(['The run says what it did.', 'The summary names it.'])
})

test('a label with a colon, inside or outside the bold, or alone on its line, starts the section too (#456)', () => {
  for (const label of ['**Acceptance criteria:**', '**Acceptance criteria**:', 'Acceptance criteria:', '__Done when__', '*Acceptance Criteria*', 'ACCEPTANCE CRITERIA']) {
    expect(texts(`${label}\n- the page loads\n+ the form saves\n`), label).toEqual(['the page loads', 'the form saves'])
  }
})

test('a section under a bold label ends at the next bold label or heading (#456)', () => {
  const body = ['**Acceptance criteria**', '- the page loads', '', '**Notes.** Not a criterion.', '- also not one', '## Later', '- nor this'].join('\n')
  expect(texts(body)).toEqual(['the page loads'])
})

test('a label with the criteria written on the same line is refused, naming the forms qare reads (#456)', () => {
  let error: unknown
  try {
    criteriaFromIssue('Acceptance criteria: the page loads and the form saves.')
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(IssueCriteriaError)
  expect((error as IssueCriteriaError).problem).toBe('unreadable')
  expect((error as IssueCriteriaError).message).toContain('a line of its own')
  expect((error as IssueCriteriaError).message).toContain('"## Acceptance criteria"')
})

test('an unreadable statement of criteria fails the set it is in, naming the issue, unlike an issue that states none (#456)', () => {
  expect(() => criteriaFromIssues([{ name: 'issue-157.md', body: 'Done when: it works.' }])).toThrow(/issue-157\.md: /)
  // Prose that only mentions acceptance criteria states none: a bug report closed by a one-line fix stays neutral.
  expect(criteriaFromIssues([{ name: 'issue-1.md', body: 'The run checks the acceptance criteria of the issue a pull request closes.\n\nFixes a typo.' }])).toEqual([])
})

test('the heading forms read before are read as before (#456)', () => {
  expect(texts('## Acceptance criteria\n\n- [ ] the page loads\n- [x] the form saves\n')).toEqual(['the page loads', 'the form saves'])
  expect(texts('### Done when\n* it works\n')).toEqual(['it works'])
})
