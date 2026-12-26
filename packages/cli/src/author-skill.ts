import { lstat, readFile, readlink, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { InitFile } from '@qare/core'

const skill = new URL('../skills/qare-author/SKILL.md', import.meta.url)

async function entry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Inspect both destinations before writing either. OpenCode also reads .agents/skills. */
export async function planAuthorSkill(repo: string): Promise<InitFile[]> {
  if (!(await stat(repo)).isDirectory()) throw new Error('qare init needs a project directory')
  const content = await readFile(skill, 'utf8')
  const files: InitFile[] = []
  for (const root of ['.agents', '.claude']) {
    const path = `${root}/skills/qare-author/SKILL.md`
    let shared = false
    for (const dir of [root, `${root}/skills`, `${root}/skills/qare-author`]) {
      const full = join(repo, dir)
      const existing = await entry(full)
      if (!existing) break
      if (existing.isDirectory()) continue
      // Some projects share this directory. Write only through the checked .agents path.
      if (dir === '.claude/skills' && existing.isSymbolicLink() && await readlink(full) === '../.agents/skills') {
        shared = true
        break
      }
      throw new Error(`cannot install qare-author through ${dir}: expected a directory, not a file or link`)
    }
    if (shared) continue
    const full = join(repo, path)
    const existing = await entry(full)
    if (!existing) files.push({ path, content })
    else if (!existing.isFile() || await readFile(full, 'utf8') !== content) {
      throw new Error(`kept ${path}: compare the existing skill with the bundled version before installing qare-author`)
    }
  }
  return files
}
