/**
 * Type-check cost of three generated machines (see `types-fixture.ts`) against the built
 * declaration files. Prints one JSON line. `net` is the cost of the machines alone: the
 * control program has the same imports and no machine.
 *
 * One checker, so instantiations and types do not depend on how tsc splits the files.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildLibrary, hostLoad, medianCost, repositoryRoot, runTsc } from "./tsc.js";
import { controlSource, domainSource, machineSource } from "./types-fixture.js";

const runs = 3;
const machineCount = 3;

// Under node_modules, so that `effect` resolves and no tool of the repository reads it.
const directory = join(repositoryRoot, "node_modules", ".cache", "types-benchmark");
rmSync(directory, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });

const machineFiles = Array.from({ length: machineCount }, (_, index) => `machine-${index}.ts`);
writeFileSync(join(directory, "domain.ts"), domainSource);
writeFileSync(join(directory, "control.ts"), controlSource);
machineFiles.forEach((file, index) => {
  writeFileSync(join(directory, file), machineSource(index));
});

const writeProject = (name: string, files: ReadonlyArray<string>): void => {
  writeFileSync(
    join(directory, name),
    JSON.stringify({
      compilerOptions: {
        target: "esnext",
        module: "preserve",
        moduleResolution: "bundler",
        lib: ["dom", "esnext"],
        types: [],
        strict: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        noEmit: true,
        paths: { "effect-machine": [join(repositoryRoot, "dist", "index.d.ts")] },
      },
      files,
    }),
  );
};
writeProject("tsconfig.control.json", ["control.ts"]);
writeProject("tsconfig.json", ["control.ts", ...machineFiles]);

buildLibrary();

const load = hostLoad();
const measure = (project: string) => {
  const results = Array.from({ length: runs }, () =>
    runTsc(join(repositoryRoot, "node_modules", ".bin", "tsc"), directory, [
      "--project",
      project,
      "--checkers",
      "1",
    ]),
  );
  const errors = results[0]!.errors;
  if (errors.length > 0) {
    throw new Error(`the fixture does not compile:\n${errors.slice(0, 10).join("\n")}`);
  }
  return medianCost(results.map((result) => result.cost));
};

const control = measure("tsconfig.control.json");
const total = measure("tsconfig.json");
console.log(
  JSON.stringify({
    name: "types",
    ...total,
    net: {
      instantiations: total.instantiations - control.instantiations,
      types: total.types - control.types,
      memoryKb: total.memoryKb - control.memoryKb,
      checkSeconds: Number((total.checkSeconds - control.checkSeconds).toFixed(3)),
    },
    runs,
    load,
  }),
);
