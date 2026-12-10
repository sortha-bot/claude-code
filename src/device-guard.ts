import { createHash } from 'node:crypto'

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

/**
 * Remembers the hash of the device token at start. If device.json later holds a different token (re-paired, edited, removed),
 * `token()` stops handing out any token and `onChange` fires once, so a remote session cannot swap the identity under a running agent.
 */
export class DeviceGuard {
  private changed = false

  constructor(
    private readonly load: () => { token: string } | null,
    private readonly expectedHash: string,
    private readonly onChange: () => void,
  ) {}

  static fromCurrent(load: () => { token: string } | null, onChange: () => void): DeviceGuard | null {
    const d = load()
    return d ? new DeviceGuard(load, sha256(d.token), onChange) : null
  }

  get hash(): string { return this.expectedHash }

  /** Re-reads device.json. @returns the token while it is still the original one. */
  check(): string | null {
    const d = this.load()
    if (d && sha256(d.token) === this.expectedHash) return d.token
    if (!this.changed) { this.changed = true; this.onChange() }
    return null
  }
}
