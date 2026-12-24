import { useAtomValue } from "@effect/atom-react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Effect, Schema } from "effect";
import { type ActorRef, Event, Machine, State } from "effect-machine";
import * as ActorAtom from "effect-machine/atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vitest";

const CartState = State({ Open: { items: Schema.Finite, note: Schema.String } });
const CartEvent = Event({ Add: { items: Schema.Finite }, Note: { note: Schema.String } });
const cartMachine = Machine.make({
  state: CartState,
  event: CartEvent,
  initial: CartState.Open({ items: 0, note: "" }),
})
  .when(
    CartState.Open,
    CartEvent.Add,
    ({ state, event }) => state.items + event.items <= 2,
    ({ state, event }) => CartState.Open.with(state, { items: state.items + event.items }),
  )
  .on(CartState.Open, CartEvent.Note, ({ state, event }) =>
    CartState.Open.with(state, { note: event.note }),
  );

let renders = 0;

// Every Atom is made in the render, with no `useMemo`.
function Cart({ actor }: { actor: ActorRef<typeof CartState.Type, typeof CartEvent.Type, never> }) {
  renders += 1;
  const items = useAtomValue(ActorAtom.field(actor, "items"));
  const canAdd = useAtomValue(ActorAtom.canSync(actor, CartEvent.Add({ items: 1 })));
  const answer = useAtomValue(ActorAtom.can(actor, CartEvent.Add({ items: 2 })));
  const canAddTwo = AsyncResult.getOrElse(answer, () => false);
  return (
    <output>
      {items}, one: {String(canAdd)}, two: {String(canAddTwo)}
    </output>
  );
}

it("a component asks for its Atoms in the render, and renders only for a new answer", () =>
  Effect.gen(function* () {
    const text = () => screen.getByRole("status").textContent;
    const settle = (expected: string) =>
      Effect.promise(() => waitFor(() => expect(text()).toBe(expected)));
    const actor = yield* Machine.spawn(cartMachine);
    yield* actor.start;
    render(<Cart actor={actor} />);
    yield* settle("0, one: true, two: true");
    const settled = renders;
    expect(settled).toBeLessThanOrEqual(3);
    act(() => actor.client.send(CartEvent.Note({ note: "no onions" })));
    yield* actor.waitFor((state) => state.note === "no onions");
    expect(text()).toBe("0, one: true, two: true");
    expect(renders).toBe(settled);
    act(() => actor.client.send(CartEvent.Add({ items: 1 })));
    yield* settle("1, one: true, two: false");
    act(() => actor.client.send(CartEvent.Add({ items: 1 })));
    yield* settle("2, one: false, two: false");
  }).pipe(Effect.scoped, Effect.runPromise));
