/**
 * A scheduler that runs ready fibers in a repeatable order, and knows when none is ready.
 *
 * @internal
 */
import { Effect, Scheduler } from "effect";
import type { Fiber } from "effect";

/** A small generator of repeatable numbers from 0 to 1 (mulberry32). */
const makeRandom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

/** Order 0 is first in, first out, as in an app. Each other order is its own fixed shuffle. */
export class OrderedScheduler implements Scheduler.Scheduler, Scheduler.SchedulerDispatcher {
  readonly executionMode = "async";
  readonly #host = new Scheduler.MixedScheduler();
  readonly #tasks: Array<() => void> = [];
  readonly #next: () => number;
  #armed = false;
  #idle: Array<() => void> = [];

  constructor(order: number) {
    const random = makeRandom(order);
    this.#next = () => {
      if (order === 0) return 0;
      return Math.floor(random() * this.#tasks.length);
    };
  }

  shouldYield(fiber: Fiber.Fiber<unknown, unknown>): boolean {
    return this.#host.shouldYield(fiber);
  }

  // All fibers share one queue. With a queue for each fiber, the order between them is fixed.
  makeDispatcher(): Scheduler.SchedulerDispatcher {
    return this;
  }

  scheduleTask(task: () => void): void {
    this.#tasks.push(task);
    this.#arm();
  }

  flush(): void {
    while (this.#tasks.length > 0) {
      const [task] = this.#tasks.splice(this.#next(), 1);
      task?.();
    }
  }

  /** Wait until no fiber is ready and the pending promises had a turn. */
  readonly settle: Effect.Effect<void> = Effect.callback<void>((resume) => {
    this.#idle.push(() => resume(Effect.void));
    this.#arm();
  });

  #arm(): void {
    if (this.#armed) return;
    this.#armed = true;
    this.#host.setImmediate(() => {
      this.#armed = false;
      if (this.#tasks.length > 0) {
        this.flush();
        // Look again after a turn of the host: a promise can make a fiber ready.
        if (this.#idle.length > 0) this.#arm();
        return;
      }
      for (const done of this.#idle.splice(0)) done();
    });
  }
}
