import type { CompanionRequest } from './companions.js'
import { isAbsolute, join, resolve } from 'node:path'

/**
 * The images a run inside the VM needs beside the flavour image (#314,
 * ADR-0014, phase 3). The VM has no registry to pull from, so the runner pulls
 * these before it boots and hands them in on the image disk. They are read from
 * the profile and from the compose file as compose itself resolves it, with no
 * network: the `image:` of every service it starts, the `FROM` of every
 * Dockerfile a service builds (with the defaults of its build arguments), the
 * images a build copies or mounts from, the frontend a Dockerfile's `syntax`
 * directive names, a command boot's image, and `base.image` for the base side.
 *
 * What cannot be read without running the build (a build argument with no
 * default, a remote build context) is named, never guessed: the
 * build then fails inside the VM, and the run says which image it needed.
 */

/** One image to hand in, and what in the run needs it. */
export interface HandedInImage {
  /** The reference as the guest's builds and compose name it, with `:latest` made explicit. */
  ref: string
  /** What needs it: `<service> (image)`, `<service> (FROM in <dockerfile>)`, `app.boot.image`, `base.image`. */
  for: string[]
  /**
   * An image the run can do without: `base.image`, which the base side builds
   * in place of when it is not there. One that cannot be pulled is left out
   * and the run goes on; a required one that cannot be pulled stops the run.
   */
  optional?: true
}

/** Something that names an image qare cannot know before the build runs. */
export interface UnresolvedImage {
  for: string
  reason: string
}

export interface ImageList {
  /** Requests only. Discovery has no network. The trusted runner resolves them before pulling. */
  companions?: CompanionRequest[]
  images: HandedInImage[]
  unresolved: UnresolvedImage[]
}

/** A reference docker accepts, after substitution. */
const REFERENCE = /^[a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/

/** The reference with its tag made explicit, so a save names one image, not every tag of a repository. Undefined when it is not a reference. */
export function imageRef(written: string): string | undefined {
  const ref = written.trim()
  if (ref === '' || !REFERENCE.test(ref)) return undefined
  if (ref.includes('@')) return ref
  const last = ref.slice(ref.lastIndexOf('/') + 1)
  return last.includes(':') ? ref : `${ref}:latest`
}

/** Collects images by reference, in the order first named, merging what needs each. */
export class ImageCollector {
  private readonly byRef = new Map<string, HandedInImage>()
  private readonly unresolvedList: UnresolvedImage[] = []

  add(written: string, needer: string, optional = false): void {
    const ref = imageRef(written)
    if (ref === undefined) {
      this.unresolve(needer, `${JSON.stringify(written)} is not an image reference`)
      return
    }
    const known = this.byRef.get(ref)
    if (known === undefined) {
      this.byRef.set(ref, { ref, for: [needer], ...(optional ? { optional: true as const } : {}) })
      return
    }
    if (!known.for.includes(needer)) known.for.push(needer)
    // Needed by anything that cannot do without it, it is needed.
    if (!optional) delete known.optional
  }

  unresolve(needer: string, reason: string): void {
    if (!this.unresolvedList.some((entry) => entry.for === needer && entry.reason === reason)) this.unresolvedList.push({ for: needer, reason })
  }

  list(): ImageList {
    return { images: [...this.byRef.values()], unresolved: [...this.unresolvedList] }
  }
}

/** A Dockerfile's instructions, with continuations joined and comments dropped, and its parser directives. */
function instructions(text: string): { directives: Map<string, string>; lines: string[] } {
  const raw = text.replace(/^﻿/, '').split(/\r?\n/)
  const directives = new Map<string, string>()
  let at = 0
  // Parser directives are comments of the form `# key=value` at the very top.
  for (; at < raw.length; at++) {
    const found = /^#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(raw[at] ?? '')
    if (found === null) break
    const key = (found[1] as string).toLowerCase()
    if (directives.has(key)) break
    directives.set(key, found[2] as string)
  }
  const escape = directives.get('escape') === '`' ? '`' : '\\'
  const lines: string[] = []
  let current = ''
  for (; at < raw.length; at++) {
    const line = raw[at] as string
    const trimmed = line.trim()
    if (trimmed.startsWith('#')) continue
    if (current === '' && trimmed === '') continue
    const continued = line.trimEnd().endsWith(escape)
    current += continued ? `${line.trimEnd().slice(0, -1)} ` : line
    if (!continued) {
      if (current.trim() !== '') lines.push(current.trim())
      current = ''
    }
  }
  if (current.trim() !== '') lines.push(current.trim())
  return { directives, lines }
}

/** `$NAME`, `${NAME}`, `${NAME:-default}` and `${NAME:+alternative}` expanded from the arguments; the names left undefined. */
function substitute(word: string, args: ReadonlyMap<string, string | undefined>): { value: string; undefinedNames: string[] } {
  const undefinedNames: string[] = []
  const value = word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, op, operand, bare) => {
    const name = (braced ?? bare) as string
    const set = args.get(name)
    if (op === ':-' || op === '-') return set === undefined || (op === ':-' && set === '') ? (operand as string) : set
    if (op === ':+' || op === '+') return set === undefined || (op === ':+' && set === '') ? '' : (operand as string)
    if (set === undefined) undefinedNames.push(name)
    return set ?? ''
  })
  return { value, undefinedNames }
}

/** The flags at the front of an instruction's arguments, and the words after them. */
function flagsOf(rest: string): { flags: string[]; words: string[] } {
  const words = rest.split(/\s+/).filter((word) => word !== '')
  const flags: string[] = []
  while (words.length > 0 && (words[0] as string).startsWith('--')) flags.push(words.shift() as string)
  return { flags, words }
}

/**
 * The images a Dockerfile pulls: each stage's `FROM` that is not an earlier
 * stage, a named context or `scratch`, every `COPY --from` and `RUN --mount
 * from=` that names an image, and the `syntax` frontend. Build arguments come
 * from the global `ARG`s' defaults, overridden by the ones compose passes.
 */
export function dockerfileImages(
  text: string,
  opts: { buildArgs?: Record<string, string | null | undefined>; contexts?: string[]; needer: string; into: ImageCollector },
): void {
  const { directives, lines } = instructions(text)
  const syntax = directives.get('syntax')
  if (syntax !== undefined) opts.into.add(syntax, `${opts.needer}, its syntax directive`)
  const given = opts.buildArgs ?? {}
  const args = new Map<string, string | undefined>()
  const stages = new Set<string>((opts.contexts ?? []).map((name) => name.toLowerCase()))
  let stageCount = 0
  const reference = (written: string, how: string): void => {
    const { value, undefinedNames } = substitute(written, args)
    if (undefinedNames.length > 0) {
      opts.into.unresolve(
        `${opts.needer}, ${how}`,
        `${written} names the build argument${undefinedNames.length === 1 ? '' : 's'} ${undefinedNames.join(', ')}, which ${undefinedNames.length === 1 ? 'has' : 'have'} no default and no value from compose, so the image is known only once the build runs`,
      )
      return
    }
    const lower = value.toLowerCase()
    if (lower === 'scratch' || stages.has(lower) || /^[0-9]+$/.test(value)) return
    // One pinned by digest is handed in too, and inside the VM the build
    // reads it from the handed-in layout rather than asking its registry
    // (phase 4, `pinnedBaseOverride`).
    opts.into.add(value, `${opts.needer}, ${how}`)
  }
  for (const line of lines) {
    const space = line.search(/\s/)
    const keyword = (space === -1 ? line : line.slice(0, space)).toUpperCase()
    const rest = space === -1 ? '' : line.slice(space + 1).trim()
    if (keyword === 'ARG' && stageCount === 0) {
      // ARG NAME[=default] [NAME[=default]...], before the first FROM: what FROM may name.
      for (const word of rest.split(/\s+/).filter((part) => part !== '')) {
        const eq = word.indexOf('=')
        const name = eq === -1 ? word : word.slice(0, eq)
        const fallback = eq === -1 ? undefined : word.slice(eq + 1).replace(/^(["'])(.*)\1$/, '$2')
        const passed = given[name]
        args.set(name, typeof passed === 'string' ? passed : fallback)
      }
      continue
    }
    if (keyword === 'FROM') {
      const { words } = flagsOf(rest)
      const image = words[0]
      if (image !== undefined) reference(image, `FROM ${image}`)
      if (words.length >= 3 && (words[1] as string).toUpperCase() === 'AS') stages.add((words[2] as string).toLowerCase())
      stageCount += 1
      continue
    }
    if (keyword === 'COPY' || keyword === 'ADD') {
      for (const flag of flagsOf(rest).flags) {
        const from = /^--from=(.+)$/.exec(flag)
        if (from !== null) reference(from[1] as string, `${keyword} --from=${from[1] as string}`)
      }
      continue
    }
    if (keyword === 'RUN') {
      for (const flag of flagsOf(rest).flags) {
        if (!flag.startsWith('--mount=')) continue
        const from = flag
          .slice('--mount='.length)
          .split(',')
          .map((pair) => pair.split('='))
          .find(([key]) => key === 'from')
        if (from?.[1] !== undefined) reference(from[1], `RUN --mount from=${from[1]}`)
      }
    }
  }
}

/** The part of `compose config --format json` the listing reads. */
interface ComposeService {
  image?: unknown
  build?: unknown
}

/** Reads a file of the checkout; undefined when it is not there. */
export type ReadText = (path: string) => Promise<string | undefined>

/**
 * The images a resolved compose file starts and builds from. A service that
 * builds is not pulled under its `image:`, which names what the build makes,
 * and neither is another service's `image:` that names it.
 */
export async function composeImages(config: unknown, opts: { replaced?: string[]; label: string; read: ReadText; into: ImageCollector }): Promise<void> {
  const services = typeof config === 'object' && config !== null ? ((config as { services?: unknown }).services ?? {}) : {}
  if (typeof services !== 'object' || services === null) return
  const entries = Object.entries(services as Record<string, ComposeService>).filter(([name]) => !opts.replaced?.includes(name))
  const built = new Set<string>()
  for (const [, service] of entries)
    if (service?.build !== undefined && service.build !== null && typeof service.image === 'string') built.add(imageRef(service.image) ?? service.image)
  for (const [name, service] of entries) {
    if (typeof service !== 'object' || service === null) continue
    const needer = `${opts.label} service ${name}`
    if (service.build !== undefined && service.build !== null) {
      await buildImages(service.build, needer, opts)
      continue
    }
    if (typeof service.image !== 'string') continue
    if (built.has(imageRef(service.image) ?? service.image)) continue
    opts.into.add(service.image, `${needer} (image)`)
  }
}

async function buildImages(build: unknown, needer: string, opts: { read: ReadText; into: ImageCollector }): Promise<void> {
  if (typeof build !== 'object' || build === null) return
  const spec = build as { context?: unknown; dockerfile?: unknown; dockerfile_inline?: unknown; args?: unknown; additional_contexts?: unknown }
  const contexts: string[] = []
  if (typeof spec.additional_contexts === 'object' && spec.additional_contexts !== null) {
    for (const [name, value] of Object.entries(spec.additional_contexts as Record<string, unknown>)) {
      contexts.push(name)
      if (typeof value === 'string' && value.startsWith('docker-image://')) opts.into.add(value.slice('docker-image://'.length), `${needer}, its build context ${name}`)
    }
  }
  const buildArgs = typeof spec.args === 'object' && spec.args !== null ? (spec.args as Record<string, string | null>) : {}
  if (typeof spec.dockerfile_inline === 'string') {
    dockerfileImages(spec.dockerfile_inline, { buildArgs, contexts, needer: `${needer} (inline Dockerfile)`, into: opts.into })
    return
  }
  const context = typeof spec.context === 'string' ? spec.context : '.'
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(context) || context.startsWith('git@')) {
    opts.into.unresolve(needer, `it builds from ${context}, a remote context, so its Dockerfile cannot be read before the build runs`)
    return
  }
  const dockerfile = typeof spec.dockerfile === 'string' ? spec.dockerfile : 'Dockerfile'
  const path = isAbsolute(dockerfile) ? dockerfile : join(context, dockerfile)
  const text = await opts.read(path)
  if (text === undefined) {
    opts.into.unresolve(needer, `its Dockerfile ${path} could not be read`)
    return
  }
  dockerfileImages(text, { buildArgs, contexts, needer: `${needer} (${dockerfile})`, into: opts.into })
}

/**
 * Every image reference one service's build names (its `FROM`s, `COPY
 * --from`, `RUN --mount from=` and `syntax` frontend), as the build will
 * name it once its arguments are filled in: what a build context of the same
 * name stands in for.
 */
export async function buildReferences(build: unknown, read: ReadText): Promise<string[]> {
  const into = new ImageCollector()
  await buildImages(build, 'build', { read, into })
  return into.list().images.map((image) => image.ref)
}

/** The absolute path a repository-relative compose path names. */
export function inRepo(repo: string, path: string): string {
  return isAbsolute(path) ? path : resolve(repo, path)
}
