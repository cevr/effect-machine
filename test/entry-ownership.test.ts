import { describe, expect, it } from "effect-bun-test";
import { Deferred, Effect, Schema } from "effect";

import { Event, Machine, State } from "../src/index.js";

const S = State({ Prompt: { entry: Schema.Finite }, Waiting: {} });
const E = Event({
  Leave: {},
  Return: {},
  Restart: {},
  Tick: { entry: Schema.Finite },
  Exit: { entry: Schema.Finite },
  Hold: {},
});

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
});

/**
 * The shape of an inactivity prompt: one spawn that sends with `self.send` and hands
 * `self.client.send` to a host callback. `Hold` blocks the loop, so that a test can
 * queue a signal before the event that ends the entry is processed.
 */
const makePrompt = Effect.gen(function* () {
  const seen: Array<string> = [];
  const callbacks: Array<() => void> = [];
  const sends: Array<Effect.Effect<void>> = [];
  const holding = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let entries = 0;
  const machine = Machine.make({ state: S, event: E, initial: S.Prompt({ entry: 0 }) })
    .on(S.Prompt, E.Hold, ({ state }) =>
      Deferred.succeed(holding, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(state),
      ),
    )
    .on(S.Prompt, E.Leave, () => S.Waiting)
    .on(S.Waiting, E.Return, () => S.Prompt({ entry: ++entries }))
    .reenter(S.Prompt, E.Restart, () => S.Prompt({ entry: ++entries }))
    .onAny(E.Tick, ({ state, event }) => {
      seen.push(`Tick ${event.entry} in ${state._tag}`);
      return state;
    })
    .onAny(E.Exit, ({ state, event }) => {
      seen.push(`Exit ${event.entry} in ${state._tag}`);
      return state;
    })
    .spawn(S.Prompt, ({ self, state }) =>
      Effect.sync(() => {
        callbacks.push(() => self.client.send(E.Exit({ entry: state.entry })));
        sends.push(self.send(E.Tick({ entry: state.entry })));
      }),
    );
  const actor = yield* Machine.spawn(machine);
  yield* actor.start;
  yield* settle;
  const signal = (entry: number) =>
    Effect.gen(function* () {
      yield* sends[entry]!;
      callbacks[entry]!();
    });
  return { actor, seen, signal, holding, release };
});

describe("a state entry owns what its spawn sends", () => {
  it.scopedLive("delivers the signals of the current entry", () =>
    Effect.gen(function* () {
      const { seen, signal } = yield* makePrompt;
      yield* signal(0);
      yield* settle;
      expect(seen).toEqual(["Tick 0 in Prompt", "Exit 0 in Prompt"]);
    }),
  );

  it.scopedLive("drops a signal that waits in the queue when its state exits", () =>
    Effect.gen(function* () {
      const { actor, seen, signal, holding, release } = yield* makePrompt;
      yield* actor.send(E.Hold);
      yield* Deferred.await(holding);
      yield* actor.send(E.Leave);
      yield* signal(0);
      yield* Deferred.succeed(release, undefined);
      yield* settle;
      expect((yield* actor.snapshot)._tag).toBe("Waiting");
      expect(seen).toEqual([]);
    }),
  );

  it.scopedLive("drops a signal of the old entry after its state is entered again", () =>
    Effect.gen(function* () {
      const { actor, seen, signal, holding, release } = yield* makePrompt;
      yield* actor.send(E.Hold);
      yield* Deferred.await(holding);
      yield* actor.send(E.Leave);
      yield* actor.send(E.Return);
      yield* signal(0);
      yield* Deferred.succeed(release, undefined);
      yield* settle;
      yield* signal(1);
      yield* settle;
      expect(seen).toEqual(["Tick 1 in Prompt", "Exit 1 in Prompt"]);
    }),
  );

  it.scopedLive("drops a signal of the old entry after a reenter", () =>
    Effect.gen(function* () {
      const { actor, seen, signal } = yield* makePrompt;
      yield* actor.send(E.Restart);
      yield* settle;
      yield* signal(0);
      yield* signal(1);
      yield* settle;
      expect(seen).toEqual(["Tick 1 in Prompt", "Exit 1 in Prompt"]);
    }),
  );
});
