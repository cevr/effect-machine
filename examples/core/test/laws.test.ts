// Every machine of the examples holds the laws of a machine.
import { Effect, Layer, Ref, Stream } from "effect";
import { describe, expect, it } from "effect-bun-test";
import { assertLaws } from "effect-machine/testing";

import { menuMachine, sessionMachine } from "../src/actor-system.js";
import { profileMachine } from "../src/atom.js";
import { counterMachine } from "../src/basic.js";
import { cartMachine, paymentMachine } from "../src/composition.js";
import { checkoutMachine, CheckoutPolicy } from "../src/effect-guard.js";
import { InputDevice, kioskMachine } from "../src/hardware-navigation.js";
import { accessMachine, AccessEvent } from "../src/inspection.js";
import { makePaymentMachine } from "../src/model-check.js";
import { draftMachine } from "../src/persistence.js";
import { Catalog, searchMachine } from "../src/services-and-tasks.js";
import { AttemptCounter, workerMachine } from "../src/supervision.js";

describe("the laws of a machine", () => {
  it.effect("hold for the menu", () => assertLaws(menuMachine));
  it.effect("hold for the session, which owns a child", () => assertLaws(sessionMachine));
  it.effect("hold for the profile", () => assertLaws(profileMachine));
  it.effect("hold for the counter", () =>
    assertLaws(counterMachine, { input: { count: 0, limit: 3 } }),
  );
  it.effect("hold for the cart", () => assertLaws(cartMachine));
  it.effect("hold for the charge", () =>
    assertLaws(paymentMachine, { input: { cartId: "cart", totalCents: 1 } }),
  );
  it.effect("hold for the payment", () => assertLaws(makePaymentMachine()));
  it.effect("hold for the draft", () => assertLaws(draftMachine));
  it.effect("hold for the kiosk, which reads a device", () =>
    assertLaws(kioskMachine, {
      layer: Layer.succeed(
        InputDevice,
        InputDevice.of({ presses: Stream.fromIterable(["down", "down", "center"] as const) }),
      ),
    }),
  );
  it.effect("hold for the search, which calls a service", () =>
    assertLaws(searchMachine, {
      input: { query: "tea" },
      waits: [20],
      layer: Layer.succeed(
        Catalog,
        Catalog.of({ search: () => Effect.delay(Effect.fail("unavailable" as const), 20) }),
      ),
    }),
  );
  it.effect("hold for the lock, and the runs open it", () =>
    Effect.gen(function* () {
      const codes = [
        AccessEvent.EnterCode({ code: "0000" }),
        AccessEvent.EnterCode({ code: "1234" }),
      ];
      const report = yield* assertLaws(accessMachine, { events: codes });
      expect(report.unvisitedStates).toEqual([]);
    }),
  );
  it.effect("find that the checkout has no way out", () =>
    Effect.gen(function* () {
      const layer = Layer.succeed(
        CheckoutPolicy,
        CheckoutPolicy.of({ allows: () => Effect.succeed(true) }),
      );
      const error = yield* Effect.flip(assertLaws(checkoutMachine, { layer }));
      expect(error.message).toContain("no way out of Checkout");
      yield* assertLaws(checkoutMachine, { layer, skip: ["stuck"] });
    }),
  );
  it.effect("find that the worker dies, which its supervisor expects", () =>
    Effect.gen(function* () {
      const layer = Layer.effect(
        AttemptCounter,
        Effect.map(Ref.make(0), (attempts) => ({ next: Ref.updateAndGet(attempts, (n) => n + 1) })),
      );
      const error = yield* Effect.flip(assertLaws(workerMachine, { layer }));
      expect(error.message).toContain("first attempt failed");
    }),
  );
});
