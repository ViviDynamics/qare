import { existsSync, readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

// Execute the checkout's source, never the image's compiled qare. Node's
// transformer handles parameter properties too; strip-only mode cannot.
const source = new URL('../../packages/core/src/', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.js') && context.parentURL?.startsWith(source)) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
    }
    try {
      return next(specifier, context)
    } catch (error) {
      // A raw checkout has no node_modules. Resolve only these dependencies
      // from core, preserving the import condition for Playwright's ESM entry.
      if (!['yaml', 'playwright-core'].includes(specifier) || error.code !== 'ERR_MODULE_NOT_FOUND') throw error
      const local = new URL('../node_modules/', source)
      const parentURL = existsSync(local) ? new URL('../package.json', source).href : 'file:///opt/qare/lib/packages/core/package.json'
      return next(specifier, { ...context, parentURL })
    }
  },
  load(url, context, next) {
    if (!url.startsWith(source) || !url.endsWith('.ts')) return next(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform', sourceUrl: url }),
    }
  },
})
