// What QA.md says the app's pages are, read the same way by the plan step
// and by the verifier's instructions (#503, #516).

/** A criterion about every page of a kind (#503): "every signed-in page", "each page", "all pages". */
export const EVERY_PAGE = /\b(?:every|each|all)\b(?:\s+[\w'-]+){0,3}?\s+pages?\b/i

/**
 * The pages QA.md lists (#503): the bullet lines that start with a backticked
 * path, under a heading that names pages, or anywhere when no heading does.
 */
export function qaMdPages(qaMd: string): string[] {
  const lines = qaMd.split('\n')
  const bullet = /^\s*[-*]\s+`(\/[^`\s]*)`/
  const sections: { pages: boolean; paths: string[] }[] = [{ pages: false, paths: [] }]
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) sections.push({ pages: /\bpages?\b/i.test(line), paths: [] })
    const path = bullet.exec(line)?.[1]
    if (path !== undefined) sections.at(-1)!.paths.push(path.split('?')[0]!)
  }
  const named = sections.filter((section) => section.pages)
  const paths = (named.length > 0 ? named : sections).flatMap((section) => section.paths)
  return [...new Set(paths)]
}
