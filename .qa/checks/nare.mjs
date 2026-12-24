// The profile is always a declared run input. The scripts it checks need
// not be in the diff when only the core image pin changes (#571).
import { execFileSync } from 'node:child_process'

const check = process.argv[2]
if (process.argv.length !== 3 || (check !== 'install' && check !== 'compat'))
  throw new Error('expected install or compat')

const script = `scripts/nare-${check}.mjs`
console.log(`Running node -- ${script}`)
execFileSync(process.execPath, ['--', script], { stdio: 'inherit' })
