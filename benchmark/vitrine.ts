/**
 * Type-checks Bite's Vitrine against a local build of this library: the real score of a
 * type change. Prints one JSON line with the same counters as `bench:types`.
 *
 *   bun run bench:vitrine --workspace <Bite workspace> [--runs 3] [--errors <file>]
 *
 * It replaces the installed `effect-machine` of that workspace, so give it a throwaway
 * workspace (`work new` in the Bite repository), never the base.
 */
import { cpSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { parseArgs } from "node:util";

import { buildLibrary, hostLoad, medianCost, repositoryRoot, runTsc } from "./tsc.js";

const { values } = parseArgs({
  options: {
    workspace: { type: "string" },
    runs: { type: "string", default: "3" },
    errors: { type: "string" },
  },
});
if (values.workspace === undefined) throw new Error("give --workspace <Bite workspace>");
const workspace = realpathSync(values.workspace);
if (!workspace.includes(`${sep}.work${sep}`)) {
  throw new Error(`${workspace} is not a workspace made with \`work new\``);
}
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");

const vitrine = join(workspace, "packages", "vitrine");
const installed = realpathSync(join(vitrine, "node_modules", "effect-machine"));
if (!installed.startsWith(workspace + sep)) {
  throw new Error(`${installed} is outside the workspace`);
}

buildLibrary();
// A copy and not a link: from a link, `effect` resolves to this repository's copy, and
// two copies of `effect` have two sets of types.
rmSync(join(installed, "dist"), { recursive: true, force: true });
cpSync(join(repositoryRoot, "dist"), join(installed, "dist"), { recursive: true });
cpSync(join(repositoryRoot, "package.json"), join(installed, "package.json"));

const compiler = [vitrine, workspace]
  .map((directory) => join(directory, "node_modules", ".bin", "tsc"))
  .find((path) => existsSync(path));
if (compiler === undefined) throw new Error("the workspace has no tsc");

const load = hostLoad();
const results = Array.from({ length: runs }, () => runTsc(compiler, vitrine, []));
const errors = results[0]!.errors;
if (values.errors !== undefined) writeFileSync(values.errors, errors.join("\n") + "\n");
console.log(
  JSON.stringify({
    name: "vitrine",
    ...medianCost(results.map((result) => result.cost)),
    errors: errors.length,
    runs,
    load,
  }),
);
