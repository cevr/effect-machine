// @effect-diagnostics missingPipeableSignature:off
/** Runs tsc and reads its `--extendedDiagnostics` counters. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const repositoryRoot = join(import.meta.dir, "..");

export interface TypeCost {
  readonly instantiations: number;
  readonly types: number;
  readonly memoryKb: number;
  readonly checkSeconds: number;
  readonly totalSeconds: number;
}

export interface TscResult {
  readonly cost: TypeCost;
  /** Diagnostics as `file(line,column): error TS…`, with their continuation lines. */
  readonly errors: ReadonlyArray<string>;
}

export const median = (values: ReadonlyArray<number>): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

const counter = (output: string, label: string): number => {
  const match = new RegExp(`^${label}:\\s+([\\d.]+)`, "m").exec(output);
  if (match === null) throw new Error(`tsc printed no "${label}":\n${output.slice(-2000)}`);
  return Number(match[1]);
};

const readErrors = (output: string): ReadonlyArray<string> => {
  const errors: Array<string> = [];
  for (const line of output.slice(0, output.search(/^Files:/m)).split("\n")) {
    if (/error TS\d+:/.test(line)) errors.push(line);
    else if (line.startsWith(" ") && errors.length > 0) errors.push(`${errors.pop()}\n${line}`);
  }
  return errors;
};

export const runTsc = (binary: string, cwd: string, args: ReadonlyArray<string>): TscResult => {
  const child = Bun.spawnSync(
    [
      binary,
      "--noEmit",
      "--incremental",
      "false",
      "--pretty",
      "false",
      "--extendedDiagnostics",
      ...args,
    ],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const output = child.stdout.toString() + child.stderr.toString();
  return {
    cost: {
      instantiations: counter(output, "Instantiations"),
      types: counter(output, "Types"),
      memoryKb: counter(output, "Memory used"),
      checkSeconds: counter(output, "Check time"),
      totalSeconds: counter(output, "Total time"),
    },
    errors: readErrors(output),
  };
};

export const medianCost = (costs: ReadonlyArray<TypeCost>): TypeCost => ({
  instantiations: median(costs.map((cost) => cost.instantiations)),
  types: median(costs.map((cost) => cost.types)),
  memoryKb: median(costs.map((cost) => cost.memoryKb)),
  checkSeconds: median(costs.map((cost) => cost.checkSeconds)),
  totalSeconds: median(costs.map((cost) => cost.totalSeconds)),
});

/** The 1, 5 and 15 minute load averages; `undefined` on a host without /proc. */
export const hostLoad = (): string | undefined =>
  existsSync("/proc/loadavg")
    ? readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ")
    : undefined;

/** Builds `dist`, because an application checks against the declaration files. */
export const buildLibrary = (): void => {
  const build = Bun.spawnSync(["bun", "run", "build"], {
    cwd: repositoryRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) throw new Error(build.stdout.toString() + build.stderr.toString());
};
