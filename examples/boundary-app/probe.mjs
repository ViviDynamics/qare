// The boundary example's suite (#314, phase 4): root in the guest, as pull
// request code can be through the guest's docker, tries what the runner's
// boundary must stop, and the one host it must let through. It passes only
// when every probe ends as it should; the run is then refused all the same,
// for what the probes tried, by the runner's record.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const script = join(process.cwd(), 'examples/boundary-app/probe.sh')
const ran = spawnSync('docker', ['run', '--rm', '--network', 'host', '--privileged', '-v', `${script}:/probe.sh:ro`, 'busybox:1.36', 'sh', '/probe.sh'], { stdio: 'inherit' })
process.exit(ran.status ?? 1)
