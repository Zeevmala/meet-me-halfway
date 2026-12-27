/**
 * How much of something may be done, and how soon again: a bucket that starts
 * full and refills at a steady rate. It reads no clock of its own.
 */
export interface Rate {
  /** How many at once, after a quiet time. */
  readonly burst: number;
  /** How many a second after that. */
  readonly perSecond: number;
}

export class Allowance {
  private left: number;
  private at: number;

  constructor(
    private readonly rate: Rate,
    now: number,
  ) {
    this.left = rate.burst;
    this.at = now;
  }

  /** Milliseconds until the next one is allowed. Zero when it is now. */
  wait(now: number): number {
    this.refill(now);
    return this.left >= 1
      ? 0
      : Math.ceil(((1 - this.left) / this.rate.perSecond) * 1000);
  }

  /** Use one, if one is allowed now. */
  take(now: number): boolean {
    if (this.wait(now) > 0) return false;
    this.left -= 1;
    return true;
  }

  private refill(now: number): void {
    // A clock that is set back gives nothing, and takes nothing away.
    const passed = Math.max(0, now - this.at) / 1000;
    this.at = now;
    this.left = Math.min(
      this.rate.burst,
      this.left + passed * this.rate.perSecond,
    );
  }
}
