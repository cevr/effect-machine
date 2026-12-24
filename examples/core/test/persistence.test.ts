// An actor that is stopped, written as JSON text and started again goes on as if nothing happened.
import { Arbitrary, Effect, Layer, Schema, Stream } from "effect";
import { describe, expect, it } from "effect-bun-test";
import { Machine } from "effect-machine";

import { menuMachine } from "../src/actor-system.js";
import { profileMachine } from "../src/atom.js";
import { counterMachine } from "../src/basic.js";
import { cartMachine, paymentMachine } from "../src/composition.js";
import { checkoutMachine, CheckoutPolicy } from "../src/effect-guard.js";
import { InputDevice, kioskMachine } from "../src/hardware-navigation.js";
import { accessMachine } from "../src/inspection.js";
import { makePaymentMachine } from "../src/model-check.js";
import { draftMachine } from "../src/persistence.js";
import { Catalog, searchMachine } from "../src/services-and-tasks.js";

interface Tagged {
  readonly _tag: string;
}

const survives = <S extends Tagged, E extends Tagged, R, Input>(
  name: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- accept every machine
  machine: Machine.Machine<S, E, R, any, any, Input, any>,
  options: { readonly input?: Input; readonly layer: Layer.Layer<R> },
) => {
  // The machine keeps its state type and the type of its schema apart.
  const stateSchema = machine.stateSchema as unknown as Schema.Codec<S>;
  const text = Schema.fromJsonString(Schema.toCodecJson(stateSchema));
  const run = Effect.fnUntraced(function* (events: ReadonlyArray<E>, persistAt: number) {
    let hydrate: S | undefined;
    const states: Array<string> = [];
    for (const part of [events.slice(0, persistAt), events.slice(persistAt)]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const actor = yield* Machine.spawn(machine, { input: options.input, hydrate } as never);
          yield* actor.start;
          for (const event of part) {
            if (actor.client.getLifecycle()._tag === "Active") yield* actor.call(event);
            states.push(yield* Schema.encodeEffect(text)(yield* actor.snapshot));
          }
          const written = yield* Schema.encodeEffect(text)(yield* actor.snapshot);
          hydrate = yield* Schema.decodeEffect(text)(written);
        }),
      );
    }
    return states;
  }, Effect.provide(options.layer));
  it.effect.prop(
    name,
    {
      events: Arbitrary.array(Arbitrary.schema(machine.eventSchema), { maxLength: 8 }),
      persistAt: Arbitrary.schema(Schema.Literals([0, 1, 2, 4])),
    },
    ({ events, persistAt }) =>
      Effect.gen(function* () {
        expect(yield* run(events, persistAt)).toEqual(yield* run(events, events.length));
      }),
  );
};

describe("an actor that was JSON text goes on the same", () => {
  survives("menu", menuMachine, { layer: Layer.empty });
  survives("profile", profileMachine, { layer: Layer.empty });
  survives("counter", counterMachine, { input: { count: 0, limit: 3 }, layer: Layer.empty });
  survives("cart", cartMachine, { layer: Layer.empty });
  survives("charge", paymentMachine, {
    input: { cartId: "cart", totalCents: 1 },
    layer: Layer.empty,
  });
  survives("payment", makePaymentMachine(), { layer: Layer.empty });
  survives("draft", draftMachine, { layer: Layer.empty });
  survives("lock", accessMachine, { layer: Layer.empty });
  survives("checkout", checkoutMachine, {
    layer: Layer.succeed(
      CheckoutPolicy,
      CheckoutPolicy.of({ allows: (total) => Effect.succeed(total > 10) }),
    ),
  });
  survives("kiosk", kioskMachine, {
    layer: Layer.succeed(InputDevice, InputDevice.of({ presses: Stream.never })),
  });
  survives("search", searchMachine, {
    input: { query: "tea" },
    layer: Layer.succeed(Catalog, Catalog.of({ search: () => Effect.never })),
  });
});
