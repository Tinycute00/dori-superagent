import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { shq } from "./delivery.ts";
import { memFreePct } from "./host.ts";
import { type Exec, spawnExec } from "./runtime/exec.ts";
import { HcRuntime } from "./runtime/hc/index.ts";
import { OmoHostRuntime } from "./runtime/omo-host/index.ts";
import { HerdrRuntime } from "./runtime/herdr/index.ts";
import { Runtimes } from "./runtime/registry.ts";
import {
  type LaneRuntimeChoice,
  type RuntimeChoice,
  readLaneRuntimeChoice,
  readRuntimeChoice,
} from "./runtime/select.ts";
import { AGENT_SESSION_KINDS, type RuntimeKind } from "./runtime/types.ts";
import { Store } from "./store.ts";
import { type HostLoad, KEY_RE, type Role, reservedKey } from "./store-types.ts";
import { Telemetry, type Usage } from "./telemetry.ts";

export { KEY_RE, reservedKey };

const PROMPTS = join(import.meta.dir, "..", "prompts");
const CLI = resolve(import.meta.dir, "cli.ts");

export type Deps = {
  readonly store: Store;
  /** The session runtimes: `default` opens lead/duty/loops, `lane` opens lanes, `for(ref)` reaches a stored one. */
  readonly runtimes: Runtimes;
  /** Which terminal runtime new lead/duty/loop sessions open on, and why (`dori status` prints it). Throws when none can be chosen. */
  readonly choice: () => RuntimeChoice;
  /** Where new lanes open when configured separately from `runtime` (`DORI_LANE_RUNTIME` or `laneRuntime` in config.json). */
  readonly laneChoice: () => LaneRuntimeChoice | undefined;
  readonly exec: Exec;
  readonly now: () => number;
  readonly agentCmd: string;
  readonly doriCmd: string;
  readonly host: () => HostLoad;
  readonly usage: Usage;
};

/**
 * The `dori` command embedded in a lane's prompts. Terminal runtimes carry `DORI_HOME` and `DORI_LANE` in the shell's
 * own env; an agent-session runtime (`omo-host`) runs in the host's env instead, so missing variables ride on `env`.
 */
export const laneDoriCmd = (d: Pick<Deps, "doriCmd" | "store">, key: string, runtime: RuntimeKind): string => {
  if (!AGENT_SESSION_KINDS.has(runtime)) return d.doriCmd;
  const vars: string[] = [];
  if (!/(?:^|\s)DORI_HOME=/.test(d.doriCmd)) vars.push(`DORI_HOME=${shq(d.store.root)}`);
  if (!/(?:^|\s)DORI_LANE=/.test(d.doriCmd)) vars.push(`DORI_LANE=${shq(key)}`);
  return vars.length > 0 ? `env ${vars.join(" ")} ${d.doriCmd}` : d.doriCmd;
};

/** The runtime is chosen on first use, so commands that open or reach no session work without one installed. */
export const defaultDeps = (): Deps => {
  const store = new Store();
  const configPath = join(store.root, "config.json");
  let chosen: RuntimeChoice | undefined;
  let laneChosen: LaneRuntimeChoice | undefined;
  let laneRead = false;
  let runtimes: Runtimes | undefined;
  const choice = (): RuntimeChoice => (chosen ??= readRuntimeChoice({ env: process.env, configPath }));
  const laneChoice = (): LaneRuntimeChoice | undefined => {
    if (!laneRead) {
      laneChosen = readLaneRuntimeChoice({ env: process.env, configPath });
      laneRead = true;
    }
    return laneChosen;
  };
  return {
    store,
    get runtimes() {
      // The choice is made only when a NEW session is opened: a stored session's own runtime needs none.
      runtimes ??= new Runtimes(
        () => choice().kind,
        (k) =>
          k === "hc"
            ? new HcRuntime(spawnExec)
            : k === "omo-host"
              ? new OmoHostRuntime(spawnExec)
              : new HerdrRuntime(spawnExec, process.env["DORI_HERDR_SESSION"]),
        () => laneChoice()?.kind,
      );
      return runtimes;
    },
    choice,
    laneChoice,
    exec: spawnExec,
    now: Date.now,
    agentCmd: process.env["DORI_AGENT_CMD"] ?? "omo",
    doriCmd: process.env["DORI_CMD"] ?? `DORI_HOME=${shq(store.root)} bun ${shq(CLI)}`,
    host: () => ({ load1: loadavg()[0] ?? 0, cores: cpus().length, memFreePct: memFreePct() }),
    usage: new Telemetry(store.root),
  };
};

/** `DORI_PROMPTS_DIR` when set, else the repo's `prompts/`. */
export const promptsDir = (): string => process.env["DORI_PROMPTS_DIR"] || PROMPTS;

export const prompt = (name: string, vars: Record<string, string>): string =>
  readFileSync(join(promptsDir(), name), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? `{{${k}}}`);

/** The roles `dori role` registers by hand; `dori up` also registers the two loop sessions. */
export const ROLES: readonly Role[] = ["lead", "duty"];
