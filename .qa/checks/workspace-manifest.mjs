import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

// What qare's own unit-test check (#523) holds a build to: the sources it was
// built from. pack-workspace.mjs writes the manifest in the build job, where
// git is, and unit-test.mjs reads it in the command cell, where git is not,
// so both hash a file the one way kept here.

/** Where a build is handed to the run: execute downloads the build job's artifact into qare-artefacts/ (#75). */
export const BUILD = 'qare-artefacts/workspace.tar.gz'

/** The manifest's name at the root of the packed workspace. */
export const MANIFEST = '.qare-build.json'

/**
 * A file's content hash, or a link's target: git tracks a symbolic link as
 * the path it names, and a checkout copied into the cell keeps it a link.
 */
export function hashOf(root, path) {
  const full = join(root, path)
  const stat = lstatSync(full)
  if (stat.isSymbolicLink()) return `link:${readlinkSync(full)}`
  return createHash('sha256').update(readFileSync(full)).digest('hex')
}
