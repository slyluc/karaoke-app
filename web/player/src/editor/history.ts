/**
 * Undo and redo for immutable values. Steps that carry the same `mergeKey` as the step
 * before them are folded into it (holding a nudge key down, or one run of tap-along, is
 * one thing to undo, not fifty).
 */
export class History<T> {
  private past: T[] = [];
  private future: T[] = [];
  private current: T;
  private lastKey: string | null = null;

  constructor(
    initial: T,
    private readonly limit = 300,
  ) {
    this.current = initial;
  }

  get present(): T {
    return this.current;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Record a new value. Returns false when it is the value already held. */
  push(next: T, mergeKey: string | null = null): boolean {
    if (next === this.current) return false;
    if (mergeKey === null || mergeKey !== this.lastKey) {
      this.past.push(this.current);
      if (this.past.length > this.limit) this.past.shift();
    }
    this.current = next;
    this.future = [];
    this.lastKey = mergeKey;
    return true;
  }

  /** The next step starts fresh even if it carries the same merge key. */
  seal(): void {
    this.lastKey = null;
  }

  undo(): T | null {
    const previous = this.past.pop();
    if (previous === undefined) return null;
    this.future.push(this.current);
    this.current = previous;
    this.lastKey = null;
    return previous;
  }

  redo(): T | null {
    const next = this.future.pop();
    if (next === undefined) return null;
    this.past.push(this.current);
    this.current = next;
    this.lastKey = null;
    return next;
  }

  /** Forget everything and start from `value`. */
  reset(value: T): void {
    this.past = [];
    this.future = [];
    this.current = value;
    this.lastKey = null;
  }
}
