# Type climb

Each step is one change on the one before. "Generated" is `bun run bench:types` (3 runs, median), "Vitrine" is Bite's Vitrine at `cffc02ab900` with that build (main, step 0 and step 6: 3 runs, the others 1). The counts of instantiations do not depend on the host's load; the check times do.

| Step                              | Generated: instantiations | Change |         Check s |       Memory MB | Vitrine: instantiations | Check s | Memory MB |
| --------------------------------- | ------------------------: | -----: | --------------: | --------------: | ----------------------: | ------: | --------: |
| main (0.32.2)                     |                 1,631,219 |        | see BASELINE.md | see BASELINE.md |              43,397,520 |    29.8 |      4967 |
| 0: U1                             |                 1,789,169 |  +9.7% |           1.765 |             157 |              44,122,181 |    33.4 |      5012 |
| 1: one mapped type per variant    |                   825,780 | -53.8% |           1.048 |             148 |              36,048,892 |    29.9 |      4838 |
| 2: same for constructor arguments |                   731,078 | -11.5% |           1.084 |             145 |              35,766,294 |    29.3 |      4830 |
| 3: bounds by brand                |                   559,162 | -23.5% |           0.903 |             142 |              33,541,745 |    27.1 |      4818 |
| 4: no parameter for the result    |                   489,087 | -12.5% |           0.868 |             142 |              32,791,012 |    25.7 |      4817 |
| 5: condition on the value         |                   428,318 | -12.4% |           0.886 |             142 |              32,039,554 |    26.8 |      4818 |
| 6: no parameters for task events  |                   383,761 | -10.4% |           0.868 |             142 |              31,361,818 |    27.4 |      4821 |

The result: -76.5% generated and -27.7% Vitrine against main. Vitrine reports the same errors, at the same places, for step 0 and for step 6 (540 lines). The last step gains 10.3%. Each idea after it gains under 2%, so the climb stops there.

Load of the generated bench: 32 to 38, of Vitrine: 7 to 17.

The final tags (`Final`, the last type parameter of `Machine`) came after the climb. They cost 1.7% generated (390,115) and 0.1% in Vitrine (31,395,778).

## What the trace showed

`tsc --generateTrace` on one generated machine puts 1.35 s of the 1.78 s check time in its builder chain (step 6, TypeScript 6.0.3), but it gives no cost for a type. So we counted the instantiations by type and by caller, in a scratch copy of TypeScript 6.0.3 whose total differs from TypeScript 7.0.2 by 0.1%.

The builder does not expand `VariantsUnion` again. The union is one cached type. But the compiler walks all of its 40 members each time it instantiates a type that holds the union, and a member was four nested mapped types. For one machine of 653,420:

| Construct                                     |    Cost | Step    |
| --------------------------------------------- | ------: | ------- |
| Bounds of the named state, event and result   | 191,988 | 1, 3, 4 |
| `Machine<...>` that each call returns         |  84,959 | 1       |
| `HandlerContext` of each handler              |  75,461 | 1, 3    |
| `TransitionResult` (a condition on the reply) |  54,486 | 1, 5    |

1. **One mapped type per variant.** The value of a variant is one mapped type over its fields and its tag. Optional keys, mutable keys and reply metadata still use the type of `effect`. `test/variant-value-types.test.ts` compares both.
2. **Arguments of a constructor.** The same change for `State.Variant(args)`.
3. **Bounds by brand.** `NS extends StateOf<_SD>` became a bound on the brand of the schema. The brand is enough because it depends on the schema.
4. **No type parameter for the result.** A handler returns `StateOf<_SD>`, not `RS extends StateOf<_SD>`: a bound is instantiated by each call.
5. **The condition on the reply is on the value**, not around the whole result, so the state union is in one branch only.
6. **No type parameters for the events of a task**, as in step 4.

## Rejected

Each is compared with the state just before that step.

| Before step | Change                                                                 | Result            | Reason                                                         |
| ----------- | ---------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------- |
| 1           | `NS extends State` in place of `StateOf<_SD>` (the catalog's proposal) | +2.1%             | It walks the same union, and 30 type errors in this repository |
| 3           | The same after step 2                                                  | +0.3%             | As above                                                       |
| 4           | `.on` and the others return `this`                                     | -1.3%             | Loses the requirements (`R`) of a handler                      |
| 4           | Step 5 without step 4                                                  | -11%              | Seven correct calls stop compiling: `RS` is not inferred       |
| 5           | `State & BrandedState` as the result                                   | +8.9%             | One more intersection for each member                          |
| 6           | `variants` without `PayloadFields`                                     | -0.1%             | Under 2%, and wrong for an event with a reply                  |
| 6           | `with` with a key remap in place of `Omit`                             | +12%              | One more mapped type for each call                             |
| after 6     | `HandlerContext` as an inline object                                   | -0.3%             | Under 2%                                                       |
| after 6     | `MachineSchemaBase` and `VariantWith` as type aliases                  | -0.05%, 0%        | Under 2%                                                       |
| after 6     | No use of `Schema.Struct.Type` at all                                  | -8.4% at the best | Optional and mutable keys and replies need it (66 type errors) |

## What is left

For one machine, 182,714: about 72,000 are the schemas and `Machine.make`, before the first builder call. The largest item of the calls is the returned `Machine<State, Event, ...>` (29,575, or 16%). It names both unions, and they are public type parameters. To remove that cost, `Machine` must take the schemas only, which changes every signature that names a machine.

# After the climb

## U4: one step

The types cost nothing: 390,115 generated (equal), 31,456,204 in Vitrine (+0.2%, for the new functions).

Runtime, in millions of CPU instructions (`perf stat`, processes that alternate). The first version of the shared step cost `actor-send` 5%. The step alone was not slower: 1,732 instructions against 1,721. The cost was in what each event allocates around it.

| Step                                                                                      | actor-send against U3 |
| ----------------------------------------------------------------------------------------- | --------------------: |
| First version: `settle` and `apply` are closures inside the step                          |                 +5.3% |
| Test on a field in place of `isEffect`: rejected                                          |                 +5.2% |
| No closure in a function that each event passes                                           |                 +1.4% |
| No closure and no list of guard results for a handler without a guard                     |                 +1.9% |
| `processQueued` as one `Effect.fnUntraced`, not a new `Effect.gen` closure for each event |                  0.0% |

Two runs of one version differ by up to 1%. The fourth row stays because it takes `simulate` from -46% to -53%.

| Case                     |    U3 |    U4 | Change | Control |
| ------------------------ | ----: | ----: | -----: | ------: |
| simulate                 | 16796 |  7631 | -54.7% |   +0.2% |
| actor-send               | 38995 | 39029 |  -0.5% |   +0.6% |
| actor-call               | 44666 | 45169 |  +1.1% |       - |
| actor-send-1-subscribers | 43556 | 43367 |  -0.4% |   -0.1% |
| actor-send-8-subscribers | 62828 | 62870 |  +0.1% |       - |
| subscribe-unsubscribe    |  4794 |  4712 |  -1.3% |   -0.6% |
| forty-state-send         | 27255 | 26874 |  -3.3% |   +2.5% |
| task-round-trip          | 28052 | 27872 |  -1.6% |   +1.0% |
| spawn-start-stop         | 18360 | 17958 |  -1.6% |   -2.8% |

"Control" is U3 against U3, and the change is against both U3 runs. The table is the median of 3 runs. `actor-call` and `actor-send-8-subscribers` moved by 5 points between two such runs, so they are the median of 7, and `actor-call` does 5 times the work there.

## U6: unhandled events

Types: 390,115 generated (equal), 31,456,314 in Vitrine (+110). The check for an unhandled event runs only when no handler took the event.

| Case                     |    U3 |    U6 | Change | Control |
| ------------------------ | ----: | ----: | -----: | ------: |
| simulate                 | 16969 |  7757 | -54.4% |   +0.4% |
| actor-send               | 38805 | 39311 |  +0.5% |   +0.8% |
| actor-call               | 12662 | 12908 |  +0.7% |   +1.2% |
| actor-send-1-subscribers | 43525 | 44054 |  +1.4% |   -0.6% |
| actor-send-8-subscribers | 62623 | 63604 |  +1.6% |       - |
| subscribe-unsubscribe    |  4734 |  4687 |  -1.1% |   +0.3% |
| forty-state-send         | 27885 | 27239 |  -2.3% |   -0.6% |
| task-round-trip          | 28008 | 28094 |  +0.1% |   +0.5% |
| spawn-start-stop         | 18060 | 18022 |  -0.6% |   +1.2% |

Median of 5 runs; `actor-send-8-subscribers` of 7, because the first 5 gave +2.1%.

# Runtime climb

U8, against U5 (its runtime is equal to U6). Unit: millions of CPU instructions in user mode (`perf stat`), start of bun included. A step stays when it gains over 2% on a case and loses over 1% on none.

## What the profile showed

The five highest self times of each case, before the climb. "Stack" is `new Error`, which each span makes to find its caller.

| Case                     | 1                           | 2                        | 3                       | 4                    | 5                       |
| ------------------------ | --------------------------- | ------------------------ | ----------------------- | -------------------- | ----------------------- |
| simulate                 | `completeTransition` 13.7%  | the `simulate` loop 8.0% | new Effect 7.8%         | `completeStep` 6.3%  | `stepImmediate` 5.9%    |
| actor-send               | `runLoop` 8.7%              | stack 8.6%               | new Effect 4.9%         | clock of a span 4.6% | `BigInt` 3.3%           |
| actor-call               | `runLoop` 10.4%             | new Effect 6.3%          | stack 6.1%              | build an Effect 3.9% | clock of a span 3.8%    |
| actor-send-1-subscribers | `runLoop` 8.2%              | stack 7.6%               | new Effect 5.4%         | clock of a span 4.3% | `Context` add 3.1%      |
| actor-send-8-subscribers | context of a new fiber 7.7% | `runLoop` 7.6%           | stack 6.1%              | new Effect 5.5%      | `Context` add 5.2%      |
| subscribe-unsubscribe    | `runLoop` 12.9%             | new Effect 9.2%          | context of a fiber 7.2% | build an Effect 4.4% | `subscribeToState` 3.6% |
| forty-state-send         | stack 9.7%                  | `runLoop` 7.1%           | clock of a span 5.2%    | new Effect 4.9%      | open a span 3.9%        |
| task-round-trip          | stack 9.8%                  | `runLoop` 7.8%           | clock of a span 5.1%    | open a span 4.2%     | context of a fiber 4.0% |
| spawn-start-stop         | new Effect 6.2%             | stack 4.6%               | `runLoop` 4.3%          | `Effect.fn` 2.8%     | build an Effect 2.5%    |

Spans and their stacks were 26% of `actor-send` in total. An event opened 3 spans (4 with 40 states, 7 with a task) although nobody inspected the actor. With 8 subscribers, 34% of the time started one fiber for each listener and event.

## Steps

The change is against the step before, on the case that gains most.

| Step | Change                                                                               | Case                     |   Gain | Rounds |
| ---- | ------------------------------------------------------------------------------------ | ------------------------ | -----: | -----: |
| 1    | No span for an inspection event that nobody reads                                    | actor-send               | -44.3% |      3 |
| 2    | An event that nobody inspects has error hooks only, so its transition is synchronous | actor-call               | -18.7% |      3 |
| 3    | The state ref is written directly, without its write permit                          | actor-send               |  -9.2% |      3 |
| 4    | A listener reads its buffer without a fiber                                          | actor-send-8-subscribers | -48.5% |      3 |
| 5    | One `catchCause` around the loop, not one for each event                             | actor-send               |  -6.1% |      3 |
| 6    | `send` is one `Effect.sync`                                                          | actor-send-1-subscribers | -23.6% |      3 |
| 7    | `call` without a generator                                                           | actor-call               | -16.3% |      7 |
| 8    | A state without effects skips `enterState`                                           | forty-state-send         | -48.6% |      7 |
| 9    | `onStateChange` returns nothing without a store                                      | actor-send               | -14.5% |      7 |
| 10   | A subscription does not take the replayed state                                      | subscribe-unsubscribe    |  -5.2% |      7 |
| 11   | No spans for the internal work of a spawn                                            | spawn-start-stop         |  -3.9% |      7 |
| 12   | `processQueued` is a plain function; only real work makes an Effect                  | actor-send               | -10.9% |     21 |
| 13   | `call` gets a plain path of its own                                                  | actor-call               |  -8.4% |     21 |

Two copies of one version differ by up to 0.5% with 21 rounds, up to 3% with 7 (`spawn-start-stop`; the others up to 1.5%), and up to about 4% with 3. So the 1% limit is checked on all cases for steps 7, 12 and 13 only (step 7 as the code of step 11 with and without it). Steps 9 to 11 were measured on the cases that they touch. With 3 rounds, steps 1 to 6 and 8 showed losses of up to 5% on single cases, which cannot be told from noise. The result below is what shows that no case lost.

## Result

| Case                     | Before | After | Change |
| ------------------------ | -----: | ----: | -----: |
| simulate                 |   6240 |  6238 |  -0.0% |
| actor-send               |  17199 |  4004 | -76.7% |
| actor-call               |  10893 |  3813 | -65.0% |
| actor-send-1-subscribers |  19142 |  4580 | -76.1% |
| actor-send-8-subscribers |  26754 |  5395 | -79.8% |
| subscribe-unsubscribe    |   4076 |  3763 |  -7.7% |
| forty-state-send         |  15980 |  3885 | -75.7% |
| task-round-trip          |  17360 | 11399 | -34.3% |
| spawn-start-stop         |  11748 | 11247 |  -4.3% |

Median of 7 rounds. The 2% that U6 cost with 8 subscribers is won back.

Allocations (`bench:allocations`, bytes for each operation):

| Case                     | Before |  After | Change |
| ------------------------ | -----: | -----: | -----: |
| simulate                 |    878 |    878 |   0.0% |
| actor-send               |  22081 |   3875 | -82.5% |
| actor-call               |  25703 |   6973 | -72.9% |
| actor-send-1-subscribers |  24519 |   4104 | -83.3% |
| actor-send-8-subscribers |  41338 |   5366 | -87.0% |
| subscribe-unsubscribe    |   9355 |   8185 | -12.5% |
| forty-state-send         |  33759 |   5100 | -84.9% |
| task-round-trip          |  63003 |  32526 | -48.4% |
| spawn-start-stop         | 174146 | 156287 | -10.3% |

## Reports for a late inspector

Step 2 asked once for each event whether somebody inspects the actor, so an inspector that joined during an event missed the rest of it. The runtime now asks before each report. Step 11 now applies only when nobody inspects the actor.

Millions of CPU instructions, each case 8 times in a process, median of 9 rounds, concurrent JIT and GC threads off:

| Case                     | Before the climb | After the climb |   Now | Now against before |
| ------------------------ | ---------------: | --------------: | ----: | -----------------: |
| simulate                 |             7406 |            7399 |  7341 |              -0.9% |
| actor-send               |            39268 |            7596 |  7541 |             -80.8% |
| actor-call               |            13494 |            4362 |  4303 |             -68.1% |
| actor-send-1-subscribers |            43514 |            8555 |  8534 |             -80.4% |
| actor-send-8-subscribers |            63205 |            9972 |  9913 |             -84.3% |
| subscribe-unsubscribe    |             4741 |            4433 |  4539 |              -4.3% |
| forty-state-send         |            27152 |            5289 |  5417 |             -80.0% |
| task-round-trip          |            28011 |           16825 | 17090 |             -39.0% |
| spawn-start-stop         |            17999 |           17310 | 17108 |              -5.0% |

Two copies of the version after the climb differ by at most 0.1% (21 rounds), so the 1.5 to 2.5% more for `subscribe-unsubscribe`, `forty-state-send` and `task-round-trip` is real. For the first two it is a fixed cost of a process, not of an operation: with 4 times the operations it stays at 0.10 to 0.15 thousand million instructions, which is then 1%. From 8 to 32 repeats, `subscribe-unsubscribe` adds 6351 now and 6362 after the climb, and `forty-state-send` 9114 and 9089. It is probably the compiler of the engine; that was not proven.

## Rejected at run time

| Change                                                          | Result                                                   | Reason                                                                                                  |
| --------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Write `latestTransition` without its permit, like the state ref | 20 tests fail                                            | The tests of subscribe and wait order hold this permit to stop the actor between a write and its notice |
| Step 13 inside the function of `send`, with a closure           | actor-call -11.5%, actor-send +1.1%                      | Loses over 1%                                                                                           |
| The same without the closure                                    | actor-call -12.2%, actor-send +1.6%, 8 subscribers +2.7% | Loses over 1%                                                                                           |
| An index in place of `Array.at(-1)`                             | -1.1% at the best                                        | Under 2%: the climb stops here                                                                          |

The highest costs that are left in `actor-send` are the run loop of `effect` and the Effects it makes.
