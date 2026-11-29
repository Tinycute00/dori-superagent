import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { FakeOmoHost, writeGoal } from "../../../../test/fake-omo-host.ts";
import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-11-20T02:00:00.000Z");
let state: ReturnType<typeof withState>;
let world: World;
let host: FakeOmoHost;

beforeEach(() => {
  state = withState();
  world = newWorld();
  host = new FakeOmoHost(join(state.dir, "sessions"));
});
afterEach(() => state.done());

const runner = (): Runner => {
  const rest = fakeRunner(world);
  return async (argv) => {
    if (argv[0] !== "omo") return rest(argv);
    const r = await host.exec("omo", argv.slice(1));
    if (argv[3] === "prompt") writeGoal(host.sessions.get(argv[4] ?? "")!, "active");
    return { code: r.code, out: r.stdout.trim(), err: r.stderr };
  };
};

const deps = (defaultModel: string) => ({
  ...depsFor(world, fakeClock(T0), state.dir, {
    runtime: "hc",
    laneRuntime: "omo-host",
    laneWorkspace: "g1",
    defaultModel,
  }),
  run: runner(),
});

test.each([
  ["empty-default", "", undefined],
  ["blank-default", "   ", undefined],
  ["blank-override", "anthropic/claude-opus-5-5", "  "],
] as const)("launch omits --model and lane.model when model is %s", async (key, defaultModel, model) => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "# brief\nDo the thing.\n");
  const r = await launchLane(deps(defaultModel), {
    key,
    title: "t",
    brief,
    done: "closed acme/app#3",
    ...(model === undefined ? {} : { model }),
  });
  expect(r.startup).toStartWith(`STARTUP_OK ${key} `);
  expect(r.lane.model).toBeUndefined();
  expect(host.calls.filter((c) => c[0] === "open").at(-1)).toEqual([
    "open",
    "--cwd",
    "/repo",
    "--name",
    `dori/g1/${key}`,
  ]);
});

test("launch forwards an explicit non-blank model override even when defaultModel is empty", async () => {
  const brief = join(state.dir, "brief.md");
  writeFileSync(brief, "# brief\nDo the thing.\n");
  const r = await launchLane(deps(""), {
    key: "explicit-model",
    title: "t",
    brief,
    done: "closed acme/app#3",
    model: "openai/gpt-5",
  });
  expect(r.startup).toStartWith("STARTUP_OK explicit-model ");
  expect(r.lane.model).toBe("openai/gpt-5");
  expect(host.calls.filter((c) => c[0] === "open").at(-1)).toEqual([
    "open",
    "--cwd",
    "/repo",
    "--model",
    "openai/gpt-5",
    "--name",
    "dori/g1/explicit-model",
  ]);
});
