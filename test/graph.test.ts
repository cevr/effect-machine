// @effect-diagnostics strictEffectProvide:off - tests are entry points
import { Effect, Schema } from "effect";
import { describe, expect, it } from "effect-bun-test";

import { Event, Machine, State } from "../src/index.js";

const S = State({
  Idle: {},
  Loading: { attempt: Schema.Finite },
  Routing: {},
  Ready: {},
  Failed: {},
  // Seeded defects: nothing enters Orphan, and nothing leaves Trap.
  Orphan: {},
  Trap: {},
  Done: {},
});
const E = Event({
  Load: {},
  Loaded: {},
  Fail: {},
  Finish: {},
  Break: {},
  Cancel: {},
  // Seeded defect: no state handles Ghost.
  Ghost: {},
});
const events = [E.Load, E.Loaded, E.Fail, E.Finish, E.Break, E.Cancel, E.Ghost];

const makeLoader = () =>
  Machine.make({ state: S, event: E, initial: S.Idle })
    .final(S.Done, () => "done")
    .on(S.Idle, E.Load, () => S.Loading({ attempt: 1 }))
    .on(S.Loading, E.Loaded, () => S.Routing)
    .immediate(S.Routing, () => S.Ready)
    .when(
      S.Loading,
      E.Fail,
      ({ state }) => state.attempt < 2,
      ({ state }) => S.Loading({ attempt: state.attempt + 1 }),
    )
    .on(S.Loading, E.Fail, () => S.Failed)
    .reenter(S.Failed, E.Load, () => S.Loading({ attempt: 1 }))
    .on(S.Ready, E.Finish, () => S.Done)
    .on(S.Ready, E.Break, () => S.Trap)
    .on(S.Orphan, E.Load, () => S.Idle)
    .onAny(E.Cancel, ({ state }) => state)
    .postpone(S.Loading, E.Finish)
    .task(S.Loading, () => Effect.never, { name: "load", onSuccess: () => E.Loaded });

describe("Machine.graph", () => {
  it.effect("lists the states, the events that each handles, and an edge for each handler", () =>
    Effect.sync(() => {
      const graph = Machine.graph(makeLoader());
      expect(graph.initial).toBe("Idle");
      expect(graph.events).toEqual(events.map((event) => event._tag));
      expect(Object.fromEntries(graph.states.map((state) => [state.tag, state.handles]))).toEqual({
        Idle: ["Load", "Cancel"],
        Loading: ["Loaded", "Fail", "Cancel"],
        Routing: ["Cancel"],
        Ready: ["Finish", "Break", "Cancel"],
        Failed: ["Load", "Cancel"],
        Orphan: ["Load", "Cancel"],
        Trap: ["Cancel"],
        Done: [],
      });
      expect(graph.states.find((state) => state.tag === "Loading")).toMatchObject({
        final: false,
        postpones: ["Finish"],
        effects: [{ method: "task", name: "load" }],
      });
      const plain = { guarded: false, reenter: false, wildcard: false };
      expect(graph.edges.filter((edge) => edge.from === "Loading")).toEqual([
        { ...plain, from: "Loading", event: "Loaded" },
        { ...plain, from: "Loading", event: "Fail", guarded: true },
        { ...plain, from: "Loading", event: "Fail" },
        { ...plain, from: "Loading", event: "Cancel", wildcard: true },
      ]);
      expect(graph.edges.filter((edge) => edge.from === "Routing")).toEqual([
        { ...plain, from: "Routing", event: undefined },
        { ...plain, from: "Routing", event: "Cancel", wildcard: true },
      ]);
      expect(graph.edges.filter((edge) => edge.from === "Failed" && edge.reenter)).toHaveLength(1);
      expect(graph.edges.some((edge) => edge.from === "Done")).toBe(false);
    }),
  );
});

describe("Machine.explore", () => {
  it.effect("finds exactly the states and transitions of a known machine", () =>
    Effect.gen(function* () {
      const found = yield* Machine.explore(makeLoader(), { events });
      const one = S.Loading({ attempt: 1 });
      const two = S.Loading({ attempt: 2 });
      const [load, loaded, fail] = [E.Load, E.Loaded, E.Fail];
      expect(found.status).toBe("complete");
      // The states come with their shortest paths, nearest first.
      expect(found.states).toEqual([
        { state: S.Idle, path: [] },
        { state: one, path: [load] },
        { state: S.Ready, path: [load, loaded] },
        { state: two, path: [load, fail] },
        { state: S.Done, path: [load, loaded, E.Finish] },
        { state: S.Trap, path: [load, loaded, E.Break] },
        { state: S.Failed, path: [load, fail, fail] },
      ]);
      expect(found.edges).toEqual([
        { from: S.Idle, event: load, to: one },
        { from: S.Idle, event: E.Cancel, to: S.Idle },
        { from: one, event: loaded, to: S.Ready },
        { from: one, event: fail, to: two },
        { from: one, event: E.Cancel, to: one },
        { from: S.Ready, event: E.Finish, to: S.Done },
        { from: S.Ready, event: E.Break, to: S.Trap },
        { from: S.Ready, event: E.Cancel, to: S.Ready },
        { from: two, event: loaded, to: S.Ready },
        { from: two, event: fail, to: S.Failed },
        { from: two, event: E.Cancel, to: two },
        { from: S.Trap, event: E.Cancel, to: S.Trap },
        { from: S.Failed, event: load, to: one },
        { from: S.Failed, event: E.Cancel, to: S.Failed },
      ]);
    }),
  );

  it.effect("reports an unreachable state, a dead event and a trap", () =>
    Effect.gen(function* () {
      const found = yield* Machine.explore(makeLoader(), { events });
      // Routing is never stable, but the machine passes it.
      expect(found.unreachable).toEqual(["Orphan"]);
      expect(found.deadEvents).toEqual(["Ghost"]);
      expect(found.notOffered).toEqual([]);
      expect(found.stuck.map(({ state }) => state)).toEqual([S.Trap]);

      const some = yield* Machine.explore(makeLoader(), {
        events: (state) => {
          if (state._tag === "Idle") return [E.Load];
          return [E.Loaded, E.Finish];
        },
      });
      expect(some.states.map(({ state }) => state._tag)).toEqual([
        "Idle",
        "Loading",
        "Ready",
        "Done",
      ]);
      expect(some.notOffered).toEqual(["Fail", "Break", "Cancel", "Ghost"]);
      expect(some.deadEvents).toEqual([]);
    }),
  );

  it.effect("stops at its limit and says so; a key makes the machine finite", () =>
    Effect.gen(function* () {
      const Counter = State({ Counting: { count: Schema.Finite, label: Schema.String } });
      const Add = Event({ Add: {} });
      const counter = Machine.make({
        state: Counter,
        event: Add,
        initial: (label: string) => Counter.Counting({ count: 0, label }),
      }).on(Counter.Counting, Add.Add, ({ state }) =>
        Counter.Counting({ count: state.count + 1, label: state.label }),
      );
      const options = { events: [Add.Add], input: "a" };
      const bounded = yield* Machine.explore(counter, { ...options, maxStates: 5 });
      expect(bounded.status).toBe("bounded");
      expect(bounded.states).toHaveLength(5);
      const keyed = Machine.exploreSync(counter, {
        ...options,
        key: (state) => state.count % 3,
      });
      expect(keyed.status).toBe("complete");
      expect(keyed.states.map(({ state }) => state.count)).toEqual([0, 1, 2]);
      expect(keyed.edges.at(-1)?.to.count).toBe(0);
    }),
  );
});
