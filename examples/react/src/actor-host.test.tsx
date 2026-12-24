import { useAtomValue } from "@effect/atom-react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Effect, Schema } from "effect";
import { type ActorRef, ActorHost, Event, isExited, Machine, State } from "effect-machine";
import * as ActorAtom from "effect-machine/atom";
import { expect, it } from "vitest";

const PayState = State({ Waiting: {}, Paid: { receipt: Schema.String } });
const PayEvent = Event({ Pay: {} });
const payMachine = Machine.make({ state: PayState, event: PayEvent, initial: PayState.Waiting })
  .on(PayState.Waiting, PayEvent.Pay, () => PayState.Paid({ receipt: "r1" }))
  .final(PayState.Paid, ({ state }) => state.receipt);

function Receipt({
  actor,
}: {
  actor: ActorRef<typeof PayState.Type, typeof PayEvent.Type, string>;
}) {
  const state = useAtomValue(ActorAtom.make(actor));
  const lifecycle = useAtomValue(ActorAtom.lifecycle(actor));
  const receipt = PayState.$match(state, {
    Waiting: () => "waiting",
    Paid: (paid) => paid.receipt,
  });
  return (
    <output>
      {receipt}, closed: {String(isExited(lifecycle))}
    </output>
  );
}

it("a screen still reads the final state after the host took the output", () => {
  const receipts: Array<string> = [];
  const text = () => screen.getByRole("status").textContent;
  return Effect.gen(function* () {
    const host = yield* ActorHost.make({
      identity: (order: string) => order,
      spawn: () => Machine.spawn(payMachine),
    });
    yield* host.host("o1").pipe(
      ActorHost.onOutput((receipt) => Effect.sync(() => receipts.push(receipt))),
      Effect.forkScoped,
    );
    const actor = yield* host.acquire("o1");
    render(<Receipt actor={actor} />);
    expect(text()).toBe("waiting, closed: false");
    act(() => actor.client.send(PayEvent.Pay));
    yield* Effect.promise(() => waitFor(() => expect(text()).toBe("r1, closed: true")));
    expect(receipts).toEqual(["r1"]);
  }).pipe(Effect.scoped, Effect.runPromise);
});
