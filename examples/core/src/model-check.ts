import { Effect, Schema } from "effect";
import { Event, Machine, State } from "effect-machine";

const Payment = Schema.Literals(["none", "pending", "paid"]);

export const PaymentState = State({
  Cart: { payment: Payment },
  Charging: { payment: Payment, attempt: Schema.Finite },
  Offline: { payment: Payment, attempt: Schema.Finite },
  Receipt: { payment: Payment },
  Cancelled: { payment: Payment },
});

export const PaymentEvent = Event({
  Pay: {},
  Charged: {},
  Declined: {},
  ConnectionLost: {},
  Retry: {},
  Cancel: {},
});

/**
 * A customer who paid must get a receipt. A charge can be lost on the network, so the machine
 * must not take a cancel while the result of the charge is not known.
 */
export const makePaymentMachine = () =>
  Machine.make({
    state: PaymentState,
    event: PaymentEvent,
    initial: PaymentState.Cart({ payment: "none" }),
  })
    .final(PaymentState.Receipt)
    .final(PaymentState.Cancelled)
    .on(PaymentState.Cart, PaymentEvent.Pay, () =>
      PaymentState.Charging({ payment: "pending", attempt: 1 }),
    )
    .on(PaymentState.Cart, PaymentEvent.Cancel, ({ state }) => PaymentState.Cancelled.with(state))
    .on(PaymentState.Charging, PaymentEvent.Charged, () =>
      PaymentState.Receipt({ payment: "paid" }),
    )
    .on(PaymentState.Charging, PaymentEvent.Declined, () => PaymentState.Cart({ payment: "none" }))
    .on(PaymentState.Charging, PaymentEvent.ConnectionLost, ({ state }) =>
      PaymentState.Offline.with(state),
    )
    .when(
      PaymentState.Offline,
      PaymentEvent.Retry,
      ({ state }) => state.attempt < 3,
      ({ state }) => PaymentState.Charging.with(state, { attempt: state.attempt + 1 }),
    );

/** The network and the customer: every event, in every state, in any order. */
const anything = [
  PaymentEvent.Pay,
  PaymentEvent.Charged,
  PaymentEvent.Declined,
  PaymentEvent.ConnectionLost,
  PaymentEvent.Retry,
  PaymentEvent.Cancel,
];

const describe = ({
  state,
  path,
}: Machine.ExploredState<typeof PaymentState.Type, typeof PaymentEvent.Type>) => ({
  state,
  path: path.map((event) => event._tag),
});

/** The property: no order of events ends without a receipt while a charge can still succeed. */
export const isSafe = (state: typeof PaymentState.Type): boolean =>
  state._tag !== "Cancelled" || state.payment === "none";

/**
 * Check the property in every reachable state. The check is complete, not a sample. Each state
 * comes with a shortest list of events that leads to it, so a failure is a short script.
 */
export const checkPayment = (machine: ReturnType<typeof makePaymentMachine>) =>
  Effect.map(Machine.explore(machine, { events: anything }), (found) => ({
    status: found.status,
    states: found.states.length,
    violations: found.states.filter(({ state }) => !isSafe(state)).map(describe),
    // The walk also finds what the property does not ask: after three attempts, nothing leaves Offline.
    stuck: found.stuck.map(describe),
  }));
