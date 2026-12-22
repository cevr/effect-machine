/** The recipe of the README, "Restart one effect of a state", with a sibling effect that must go on. */
import { describe, expect, it, yieldFibers } from "effect-bun-test";
import { Effect, FiberHandle, Schema, Stream, SubscriptionRef } from "effect";

import { Event, Machine, State } from "../src/index.js";

const S = State({ Editing: { text: Schema.String, checked: Schema.String } });
const E = Event({ Typed: { text: Schema.String }, Checked: { text: Schema.String } });

/** What happened, in order. A check of "slow" does not end. */
const makeCheck = (log: Array<string>) => (text: string) =>
  Effect.sync(() => log.push(`check ${text}`)).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        if (text === "slow") return Effect.never;
        return Effect.void;
      }),
    ),
    Effect.onInterrupt(() => Effect.sync(() => log.push(`interrupt ${text}`))),
  );

const makeMachine = (log: Array<string>, policy: "switch" | "drop") => {
  const check = makeCheck(log);
  return Machine.make({ state: S, event: E, initial: S.Editing({ text: "", checked: "" }) })
    .on(S.Editing, E.Typed, ({ state, event }) => S.Editing.with(state, { text: event.text }))
    .on(S.Editing, E.Checked, ({ state, event }) => {
      if (event.text !== state.text) return state;
      return S.Editing.with(state, { checked: event.text });
    })
    .spawn(S.Editing, () =>
      Effect.sync(() => log.push("listener start")).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => log.push("listener stop"))),
      ),
    )
    .spawn(S.Editing, ({ self }) => {
      const checkAndSend = (text: string) =>
        check(text).pipe(Effect.andThen(self.send(E.Checked({ text }))));
      const texts = SubscriptionRef.changes(self.state).pipe(
        Stream.map((state) => state.text),
        Stream.changes,
        Stream.filter((text) => text !== ""),
      );
      if (policy === "switch") {
        return texts.pipe(
          Stream.switchMap((text) => Stream.fromEffect(checkAndSend(text))),
          Stream.runDrain,
        );
      }
      return Effect.gen(function* () {
        const handle = yield* FiberHandle.make<void>();
        yield* Stream.runForEach(texts, (text) =>
          FiberHandle.run(handle, checkAndSend(text), { onlyIfMissing: true }),
        );
      });
    });
};

const run = (policy: "switch" | "drop") =>
  Effect.gen(function* () {
    const log: Array<string> = [];
    const actor = yield* Machine.spawn(makeMachine(log, policy));
    yield* actor.start;
    yield* yieldFibers;
    yield* actor.call(E.Typed({ text: "slow" }));
    yield* yieldFibers;
    yield* actor.call(E.Typed({ text: "fast" }));
    yield* yieldFibers;
    return { log, state: yield* actor.snapshot };
  });

describe("one effect of a state", () => {
  it.scopedLive("restarts for a new value, and its sibling goes on", () =>
    Effect.gen(function* () {
      expect(yield* run("switch")).toEqual({
        log: ["listener start", "check slow", "interrupt slow", "check fast"],
        state: S.Editing({ text: "fast", checked: "fast" }),
      });
    }),
  );

  it.scopedLive("runs one at a time with onlyIfMissing", () =>
    Effect.gen(function* () {
      expect(yield* run("drop")).toEqual({
        log: ["listener start", "check slow"],
        state: S.Editing({ text: "fast", checked: "" }),
      });
    }),
  );
});
