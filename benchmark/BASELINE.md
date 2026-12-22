# Baseline: main at 7e4eb5e (0.32.2)

Measured on 22 December 2026 on a shared 16-core Linux host (Bun 1.4.1, TypeScript 7.0.2). "Load" is the host's 1, 5 and 15 minute load average when a run started. Counts (instantiations, types, bytes) do not depend on the load. Times do: compare them only between runs with a similar load.

## Type cost

`bun run bench:types` generates three machines with 40 states each, shaped like the largest machines in Bite's Vitrine, and checks them against the built `dist`. `net` is the cost after a control program without the machines is subtracted. Median of 3 runs.

| Counter        |     Total |       Net |
| -------------- | --------: | --------: |
| Instantiations | 1,631,219 | 1,603,943 |
| Types          |    59,464 |    49,081 |
| Memory (KB)    |   169,928 |    66,238 |
| Check time (s) |     1.245 |     1.201 |

Load: 9.36 10.94 11.09.

## Vitrine

`bun run bench:vitrine --workspace <workspace>` checks Bite's Vitrine (commit `cffc02ab900`, its `tsconfig.json`) with the local `dist` in place of the installed package. This is the real score of a type change. Median of 3 runs.

| Counter        |      Value |
| -------------- | ---------: |
| Instantiations | 43,455,123 |
| Types          |  3,125,441 |
| Memory (KB)    |  5,115,631 |
| Check time (s) |     29.402 |
| Errors         |        528 |

Load: 9.06 10.83 11.05.

Those 528 errors exist without any change here: `tsconfig.json` is Vitrine's editor project, which also reads test files that need other settings. Compare the list of errors (`--errors <file>`), not the number.

## Speed

`bun run bench`, operations per second. Each run is the median of 9 samples.

| Case                       |   Run 1 |   Run 2 |   Run 3 |  Median |
| -------------------------- | ------: | ------: | ------: | ------: |
| `simulate`                 | 599,660 | 826,163 | 713,669 | 713,669 |
| `actor-send`               |  50,925 |  53,678 |  48,271 |  50,925 |
| `actor-call`               |  41,364 |  45,640 |  38,185 |  41,364 |
| `actor-send-1-subscribers` |  42,237 |  42,436 |  38,037 |  42,237 |
| `actor-send-8-subscribers` |  34,783 |  27,396 |  37,193 |  34,783 |
| `subscribe-unsubscribe`    | 173,447 | 156,009 | 157,670 | 157,670 |
| `forty-state-send`         |  35,858 |  28,442 |  27,953 |  28,442 |
| `task-round-trip`          |  13,937 |  13,870 |  10,833 |  13,870 |
| `spawn-start-stop`         |   2,061 |   2,046 |   1,991 |   2,046 |

Load: run 1 9.10 11.20 11.18, run 2 8.95 10.68 11.00, run 3 15.72 11.86 11.35. Runs differ by up to 30%, so use the allocations below to judge a small change.

The same source with `effect` 4.1.7, before the pin moved to 4.2.0, had these medians of 3 runs. Load: 12.10 12.08 11.34, 11.53 11.89 11.33, 12.03 12.04 11.43. The two sets are not far enough apart, at these loads, to say that either version is faster.

| Case                       |   4.1.7 |
| -------------------------- | ------: |
| `simulate`                 | 636,766 |
| `actor-send`               |  46,200 |
| `actor-call`               |  43,248 |
| `actor-send-1-subscribers` |  35,618 |
| `actor-send-8-subscribers` |  28,073 |
| `subscribe-unsubscribe`    | 142,905 |

## Allocations

`bun run bench:allocations`, bytes per operation. Each case runs in its own process with the garbage collector and the optimizing compiler off, and the figure is the growth of the heap's capacity (`heapStats` of `bun:jsc`). It is what the code asks for; an optimized run allocates less.

| Case                       | Bytes per operation |
| -------------------------- | ------------------: |
| `simulate`                 |               2,765 |
| `actor-send`               |              22,523 |
| `actor-call`               |              26,126 |
| `actor-send-1-subscribers` |              24,977 |
| `actor-send-8-subscribers` |              41,794 |
| `subscribe-unsubscribe`    |               9,352 |
| `forty-state-send`         |              34,958 |
| `task-round-trip`          |              63,567 |
| `spawn-start-stop`         |             175,522 |

An earlier run gave the same figures within 1%.
