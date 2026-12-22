import { Deferred, Effect, Schema } from "effect";
import { expect, it, yieldFibers } from "effect-bun-test";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as ActorAtom from "../src/atom.js";
import type { ActorRef } from "../src/index.js";
import { Event, Machine, State } from "../src/index.js";

const S = State(
  { Open: {}, Closed: { reason: Schema.String } },
  { shared: { count: Schema.Finite, label: Schema.String } },
);
const E = Event({ Add: { by: Schema.Finite }, Rename: { label: Schema.String }, Check: {} });

type Actor = ActorRef<typeof S.Type, typeof E.Type, never>;
type Options = ActorAtom.CanOptions;
const asks = [
  {
    ask: (actor: Actor, event: typeof E.Type, options?: Options) =>
      ActorAtom.can(actor, event, options),
    askLast: (event: typeof E.Type, options?: Options) => ActorAtom.can(event, options),
  },
  {
    ask: (actor: Actor, event: typeof E.Type, options?: Options) =>
      ActorAtom.canSync(actor, event, options),
    askLast: (event: typeof E.Type, options?: Options) => ActorAtom.canSync(event, options),
  },
];

const makeActor = Effect.fnUntraced(function* (
  check: Effect.Effect<boolean> = Effect.succeed(true),
) {
  const machine = Machine.make({
    state: S,
    event: E,
    initial: S.Open({ count: 0, label: "a" }),
  })
    .when(
      S.Open,
      E.Add,
      ({ state, event }) => state.count + event.by <= 2,
      ({ state, event }) => S.Open.with(state, { count: state.count + event.by }),
    )
    .on(S.Open, E.Rename, ({ state, event }) => S.Open.with(state, { label: event.label }))
    .when(
      S.Open,
      E.Check,
      () => check,
      ({ state }) => state,
    );
  const actor = yield* Machine.spawn(machine);
  yield* actor.start;
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { actor, registry };
});

it.scopedLive("equal events give one atom, and another event or option gives another", () =>
  Effect.gen(function* () {
    const { actor } = yield* makeActor();
    const other = yield* makeActor();
    const refresh = Atom.make(0);
    // @effect-diagnostics-next-line abortControllerInEffect:off -- the test aborts by hand
    const { signal } = new AbortController();
    for (const { ask, askLast } of asks) {
      const atom = ask(actor, E.Add({ by: 1 }));
      expect(ask(actor, E.Add({ by: 1 }))).toBe(atom);
      expect(askLast(E.Add({ by: 1 }))(actor)).toBe(atom);
      expect(ask(actor, E.Add({ by: 2 }))).not.toBe(atom);
      expect(ask(other.actor, E.Add({ by: 1 }))).not.toBe(atom);
      const owned = ask(actor, E.Add({ by: 1 }), { refresh, signal });
      expect(owned).not.toBe(atom);
      expect(askLast(E.Add({ by: 1 }), { refresh, signal })(actor)).toBe(owned);
      expect(ask(actor, E.Add({ by: 1 }), { signal })).not.toBe(owned);
    }
    expect(ActorAtom.field(actor, "count")).toBe(ActorAtom.field(actor, "count"));
    expect(ActorAtom.field(actor, "label")).not.toBe(ActorAtom.field(actor, "count"));
  }),
);

it.scopedLive("canSync follows the state in the same tick and is false after the end", () =>
  Effect.gen(function* () {
    const { actor, registry } = yield* makeActor();
    const answers: Array<boolean> = [];
    registry.subscribe(ActorAtom.canSync(actor, E.Add({ by: 2 })), (value) => answers.push(value), {
      immediate: true,
    });
    yield* actor.call(E.Rename({ label: "b" }));
    expect(answers).toEqual([true]);
    yield* actor.call(E.Add({ by: 1 }));
    expect(answers).toEqual([true, false]);
    const add = ActorAtom.canSync(actor, E.Add({ by: 1 }));
    registry.mount(add);
    expect(registry.get(add)).toBe(true);
    yield* actor.stop;
    yield* yieldFibers;
    expect(registry.get(add)).toBe(false);
  }),
);

it.scopedLive("field gives only the changes of its field, and writes events", () =>
  Effect.gen(function* () {
    const { actor, registry } = yield* makeActor();
    const counts: Array<number> = [];
    const count = ActorAtom.field(actor, "count");
    registry.subscribe(count, (value) => counts.push(value), { immediate: true });
    yield* actor.call(E.Rename({ label: "b" }));
    registry.set(count, E.Add({ by: 2 }));
    yield* yieldFibers;
    expect(counts).toEqual([0, 2]);
  }),
);

it.scopedLive("refresh asks the guard again", () =>
  Effect.gen(function* () {
    let allowed = false;
    const { actor, registry } = yield* makeActor(Effect.sync(() => allowed));
    const refresh = Atom.make(0);
    const atom = ActorAtom.can(actor, E.Check, { refresh });
    registry.mount(atom);
    expect(yield* AtomRegistry.getResult(registry, atom)).toBe(false);
    allowed = true;
    expect(yield* AtomRegistry.getResult(registry, atom)).toBe(false);
    registry.set(refresh, 1);
    expect(yield* AtomRegistry.getResult(registry, atom)).toBe(true);
  }),
);

it.scopedLive("an abort of the owner interrupts the guard at once, and the answer is false", () =>
  Effect.gen(function* () {
    let interrupted = 0;
    const never = yield* Deferred.make<boolean>();
    const { actor, registry } = yield* makeActor(
      Deferred.await(never).pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted += 1)))),
    );
    // @effect-diagnostics-next-line abortControllerInEffect:off -- the test aborts by hand
    const owner = new AbortController();
    const check = ActorAtom.can(actor, E.Check, { signal: owner.signal });
    const add = ActorAtom.canSync(actor, E.Add({ by: 1 }), { signal: owner.signal });
    registry.mount(check);
    registry.mount(add);
    yield* yieldFibers;
    expect(registry.get(add)).toBe(true);
    expect(interrupted).toBe(0);
    owner.abort();
    // The owner clears its data right after its abort, so the guard must not run until then.
    expect(interrupted).toBe(1);
    expect(registry.get(add)).toBe(false);
    expect(yield* AtomRegistry.getResult(registry, check)).toBe(false);
  }),
);

it.scopedLive("two owners have their own answers", () =>
  Effect.gen(function* () {
    const { actor, registry } = yield* makeActor();
    // @effect-diagnostics-next-line abortControllerInEffect:off -- the test aborts by hand
    const owners = [new AbortController(), new AbortController()] as const;
    const atoms = owners.map(({ signal }) =>
      ActorAtom.canSync(actor, E.Add({ by: 1 }), { signal }),
    );
    const answers = () => atoms.map((atom) => registry.get(atom));
    for (const atom of atoms) registry.mount(atom);
    expect(answers()).toEqual([true, true]);
    owners[1].abort();
    expect(answers()).toEqual([true, false]);
    owners[0].abort();
    expect(answers()).toEqual([false, false]);
  }),
);

export const typeLaws = (actor: ActorRef<typeof S.Type, typeof E.Type>) => {
  const count: Atom.Atom<number> = ActorAtom.field(actor, "count");
  const add: Atom.Atom<boolean> = ActorAtom.canSync(actor, E.Add({ by: 1 }));
  // @ts-expect-error -- `reason` is a field of Closed only
  ActorAtom.field(actor, "reason");
  // @ts-expect-error -- not an event of the actor
  ActorAtom.canSync(actor, S.Open({ count: 1, label: "" }));
  // @ts-expect-error -- a signal is not a refresh atom
  ActorAtom.can(actor, E.Check, { refresh: new AbortController().signal });
  return { count, add };
};
