/** Times each case of `cases.ts`: 5 warm-up runs, then the median of 9. One JSON line per case. */
import { type Case, cases } from "./cases.js";
import { median } from "./tsc.js";

const milliseconds = (nanoseconds: number): number => Number((nanoseconds / 1_000_000).toFixed(3));

const measure = async ({ name, operations, run }: Case): Promise<void> => {
  for (let index = 0; index < 5; index++) await run(operations);
  const samples: Array<number> = [];
  for (let index = 0; index < 9; index++) {
    const started = Bun.nanoseconds();
    const result = await run(operations);
    samples.push(Bun.nanoseconds() - started);
    if (result !== operations) throw new Error(`${name}: expected ${operations}, got ${result}`);
  }
  const elapsed = median(samples);
  console.log(
    JSON.stringify({
      name,
      operations,
      medianMs: milliseconds(elapsed),
      operationsPerSecond: Math.round(operations / (elapsed / 1_000_000_000)),
      samplesMs: samples.map(milliseconds),
    }),
  );
};

for (const benchmarkCase of cases) await measure(benchmarkCase);
