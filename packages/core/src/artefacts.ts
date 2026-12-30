/**
 * Single-use artefacts observed during a run (#69). A mail check that declares
 * itself single use publishes the links and extracted code of the message it
 * read; a later check that references `{{mail.<name>.link}}` or
 * `{{mail.<name>.code}}` consumes the artefact the first time the harness
 * substitutes it, and a second substitution of the same value is refused with
 * the reason named: the artefact is spent, and a retry requires a fresh
 * message.
 */
export type ArtefactField = 'link' | 'code'

export class Artefacts {
  constructor(private readonly kind: 'sms' | 'mail' = 'mail') {}

  private texts?: Artefacts

  /** Keep an identically named mail and text independent, including single-use consumption. */
  forSource(kind: 'mail' | 'sms'): Artefacts {
    if (kind === this.kind) return this
    return this.texts ??= new Artefacts(kind)
  }

  private readonly ready = new Map<string, { link?: string; code?: string; singleUse: boolean }>()
  private readonly spent = new Map<string, string>()

  /** Record what a mail check read. Publishes are last-wins per name; a name maps to one message per run. */
  publish(name: string, artefacts: { link?: string; code?: string }, singleUse: boolean): void {
    this.ready.set(name, { ...artefacts, singleUse })
  }

  /**
   * Resolve `{{mail.<name>.<field>}}` for one consuming step, marking the
   * artefact spent on the first resolve. Every unresolvable case is the
   * caller's `unverified` with a reason that names the artefact, never a
   * failure: an artefact that is gone is the environment's report, not the
   * product's.
   */
  resolve(name: string, field: ArtefactField, consumer: string): { ok: true; artefact: string } | { ok: false; reason: string } {
    const outcome = this.peek(name, field)
    if (!outcome.ok) return outcome
    if (outcome.singleUse) this.spend(name, field, consumer)
    return { ok: true, artefact: outcome.artefact }
  }

  /**
   * The resolution without the consumption. A consumer that reads several
   * references peeks them all before any one is spent, so a failure on a
   * later reference does not burn earlier single-use values (#64).
   */
  peek(name: string, field: ArtefactField): { ok: true; artefact: string; singleUse: boolean } | { ok: false; reason: string } {
    const entry = this.ready.get(name)
    if (entry === undefined) {
      return { ok: false, reason: `no message was read by ${this.kind} check ${name}, so no ${field} is available to substitute` }
    }
    const value = entry[field]
    if (value === undefined) {
      const noun = field === 'link' ? 'links' : 'code'
      return { ok: false, reason: `the message read by ${this.kind} check ${name} carries no ${noun}, so there is no artefact to substitute` }
    }
    if (entry.singleUse) {
      const spentBy = this.spent.get(`${field}:${value}`)
      if (spentBy !== undefined) {
        const verb = field === 'link' ? 'follow' : 'use'
        return { ok: false, reason: `the single-use ${field} from ${this.kind} check ${name} was already consumed by criterion ${spentBy}; a retry requires a fresh message, and this run will not ${verb} the same ${field} twice` }
      }
    }
    return { ok: true, artefact: value, singleUse: entry.singleUse }
  }

  /** Commit the consumption of an artefact a peek resolved as available. */
  spend(name: string, field: ArtefactField, consumer: string): void {
    const value = this.ready.get(name)?.[field]
    if (value !== undefined) this.spent.set(`${field}:${value}`, consumer)
  }
}
