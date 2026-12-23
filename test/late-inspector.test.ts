// @effect-diagnostics strictEffectProvide:off - tests are entry points
import { Effect, Stream, Tracer } from "effect";
import { describe, expect, it, yieldFibers } from "effect-bun-test";

import {
  ActorSystemDefault,
  ActorSystemService,
  type AnyInspectionEvent,
  collectingInspector,
  Event,
  InspectorService,
  Machine,
  State,
} from "../src/index.js";

const TestState = State({ Idle: {}, Working: {} });
const TestEvent = Event({ Begin: {}, Finished: {} });

type Moment = "guard" | "effect handler" | "synchronous handler" | "state change";

/** What the inspector gets when it joins at `moment` of the first event. */
const reportsAfter = (moment: Moment, request: "send" | "call") =>
  Effect.gen(function* () {
    const events: Array<AnyInspectionEvent> = [];
    const system = yield* ActorSystemService;
    const joinAt = (now: Moment): void => {
      if (now === moment) system.inspect(collectingInspector(events));
    };
    const handler = () => {
      joinAt("synchronous handler");
      if (moment !== "effect handler") return TestState.Working;
      return Effect.sync(() => {
        joinAt("effect handler");
        return TestState.Working;
      });
    };
    const machine = Machine.make({
      state: TestState,
      event: TestEvent,
      initial: TestState.Idle,
    })
      .when(
        TestState.Idle,
        TestEvent.Begin,
        () =>
          Effect.sync(() => {
            joinAt("guard");
            return true;
          }),
        handler,
      )
      .on(TestState.Working, TestEvent.Finished, ({ state }) => state);

    const actor = yield* system.spawn("late", machine);
    if (moment === "state change") {
      yield* actor.changes.pipe(
        Stream.runForEach((state) =>
          Effect.sync(() => {
            if (state._tag === "Working") joinAt("state change");
          }),
        ),
        Effect.forkScoped,
      );
      yield* yieldFibers;
    }
    if (request === "call") yield* actor.call(TestEvent.Begin);
    else yield* actor.send(TestEvent.Begin);
    yield* yieldFibers;
    return events.map((event) => event.type);
  }).pipe(Effect.provide(ActorSystemDefault));

describe("an inspector that joins during an event", () => {
  for (const request of ["send", "call"] as const) {
    it.scopedLive(`gets the rest of the reports from a guard on (${request})`, () =>
      Effect.gen(function* () {
        expect(yield* reportsAfter("guard", request)).toEqual([
          "@machine.guard",
          "@machine.operation",
          "@machine.transition",
          "@machine.effect",
        ]);
      }),
    );

    for (const moment of ["effect handler", "synchronous handler"] as const) {
      it.scopedLive(`gets the rest of the reports from an ${moment} on (${request})`, () =>
        Effect.gen(function* () {
          expect(yield* reportsAfter(moment, request)).toEqual([
            "@machine.transition",
            "@machine.effect",
          ]);
        }),
      );
    }
  }

  // A stream of the states can run inside the write, before the entry of the new state is reported.
  it.scopedLive("gets the entry of a state that a stream of the states shows", () =>
    Effect.gen(function* () {
      expect(yield* reportsAfter("state change", "send")).toEqual(["@machine.effect"]);
    }),
  );
});

describe("the spans of a start", () => {
  /** The parent of each span, by name. */
  const recordSpans = () => {
    const parentBySpan: Record<string, string | undefined> = {};
    const tracer = Tracer.make({
      span: (options) => {
        let parent: string | undefined;
        if (options.parent._tag === "Some" && options.parent.value._tag === "Span") {
          parent = options.parent.value.name;
        }
        parentBySpan[options.name] = parent;
        return new Tracer.NativeSpan(options);
      },
    });
    return { parentBySpan, tracer };
  };
  const machine = Machine.make({ state: TestState, event: TestEvent, initial: TestState.Idle });

  it.scopedLive("name the internal work for an inspector of the spawn", () => {
    const { parentBySpan, tracer } = recordSpans();
    return Effect.gen(function* () {
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      yield* actor.stop;

      expect(parentBySpan).toMatchObject({
        "effect-machine.resolveActorSystem": "effect-machine.actor.spawn",
        "effect-machine.actorSystem.make": "effect-machine.resolveActorSystem",
        "effect-machine.runtime.create": "effect-machine.actor.spawn",
        "effect-machine.runtime.eventLoop": "effect-machine.runtime.create",
      });
    }).pipe(
      Effect.provideService(InspectorService, collectingInspector([])),
      Effect.provideService(Tracer.Tracer, tracer),
    );
  });

  it.scopedLive("name the internal work for an inspector of the system", () => {
    const { parentBySpan, tracer } = recordSpans();
    return Effect.gen(function* () {
      const system = yield* ActorSystemService;
      system.inspect(collectingInspector([]));
      yield* system.spawn("observed", machine);

      expect(parentBySpan).toMatchObject({
        "effect-machine.resolveActorSystem": "effect-machine.actor.spawn",
        "effect-machine.runtime.create": "effect-machine.actor.spawn",
        "effect-machine.runtime.eventLoop": "effect-machine.runtime.create",
      });
    }).pipe(Effect.provide(ActorSystemDefault), Effect.provideService(Tracer.Tracer, tracer));
  });

  it.scopedLive("leave out the internal work without an inspector", () => {
    const { parentBySpan, tracer } = recordSpans();
    return Effect.gen(function* () {
      const actor = yield* Machine.spawn(machine);
      yield* actor.start;
      yield* actor.stop;

      expect(parentBySpan["effect-machine.actor.spawn"]).toBe("effect-machine.spawn");
      expect(Object.keys(parentBySpan)).not.toContain("effect-machine.resolveActorSystem");
      expect(Object.keys(parentBySpan)).not.toContain("effect-machine.actorSystem.make");
      expect(Object.keys(parentBySpan)).not.toContain("effect-machine.runtime.create");
    }).pipe(Effect.provideService(Tracer.Tracer, tracer));
  });
});
