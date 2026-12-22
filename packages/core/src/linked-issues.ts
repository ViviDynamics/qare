/**
 * The issues a pull request promises to close.
 *
 * Only the closing keywords GitHub itself honours count. A bare `#12` is a
 * mention rather than a promise, and reading a mentioned issue's criteria
 * would check the wrong thing. A cross-repository link is skipped for the same
 * reason: its criteria are not this change's to satisfy, and the job reads
 * issues from the repository it runs in.
 *
 * Without a link, the description may still supply acceptance criteria.
 */
const LINK = /(?:^|[^\w/])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi

/** Read the same visible text for closing references and PR criteria (#560).
 * A template can show either in a comment or fenced example. A fence
 * inside a comment, or a comment in sample code, never opens a new block. */
export function pullRequestText(body: string): string {
  let fence: string | undefined
  let comment = false
  const visible: string[] = []
  for (const line of body.split(/\r?\n/)) {
    if (fence !== undefined) {
      const closing = /^ {0,3}(`+|~+)\s*$/.exec(line)?.[1]
      if (closing?.startsWith(fence)) fence = undefined
      continue
    }
    if (!comment) {
      // An indented block after a blank line is a code example. Keep
      // indentation on a list immediately following its heading.
      if (/^(?: {4}|\t)/.test(line) && !visible.at(-1)?.trim()) continue
      fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (fence !== undefined) continue
    }
    let text = ''
    let start = 0
    while (start < line.length) {
      const marker = comment ? '-->' : '<!--'
      const at = line.indexOf(marker, start)
      if (!comment) text += line.slice(start, at === -1 ? undefined : at)
      if (at === -1) break
      comment = !comment
      start = at + marker.length
    }
    visible.push(text)
  }
  return visible.join('\n')
}

export function linkedIssues(body: string): number[] {
  const seen: number[] = []
  for (const match of pullRequestText(String(body ?? '')).matchAll(LINK)) {
    const number = Number(match[1])
    if (!seen.includes(number)) seen.push(number)
  }
  return seen
}
