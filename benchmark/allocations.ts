/**
 * Bytes allocated per operation for each case of `cases.ts`. One JSON line per case.
 *
 * Each case runs in its own process with JSC's garbage collector off, so the growth of the
 * heap capacity is everything the case allocated. The optimizing compiler is off too: it
 * removes allocations once a function is hot, so the count would depend on when that is.
 * The figure is therefore what the code asks for, and more than an optimized run allocates.
 * It does not depend on the host's load. Capacity grows by whole 16 KiB blocks, which
 * thousands of operations make small.
 */
import { heapStats } from "bun:jsc";

import { cases } from "./cases.js";

const caseName = process.argv[2];

if (caseName === undefined) {
  for (const { name } of cases) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, name], {
      env: { ...Bun.env, BUN_JSC_useGC: "0", BUN_JSC_useDFGJIT: "0" },
      stdout: "inherit",
      stderr: "inherit",
    });
    if (child.exitCode !== 0) throw new Error(`${name} ended with exit code ${child.exitCode}`);
  }
} else {
  const benchmarkCase = cases.find(({ name }) => name === caseName);
  if (benchmarkCase === undefined) throw new Error(`no case is named ${caseName}`);
  const operations = Math.min(benchmarkCase.operations, 5_000);
  // The first run pays for what a process allocates once.
  await benchmarkCase.run(operations);
  const before = heapStats().heapCapacity;
  await benchmarkCase.run(operations);
  const allocated = heapStats().heapCapacity - before;
  console.log(
    JSON.stringify({
      name: caseName,
      operations,
      bytesPerOperation: Math.round(allocated / operations),
    }),
  );
}
