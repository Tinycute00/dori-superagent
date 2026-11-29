import { describe, expect, test } from "bun:test";
import { OmoHostRuntime } from "../src/runtime/omo-host/index.ts";
import type { CreateSpec } from "../src/runtime/types.ts";
import { FakeOmoHost } from "./fake-omo-host.ts";

const baseSpec: CreateSpec = {
  name: "fix-x",
  cwd: "/w",
  env: {},
  role: "lane",
  container: "tab",
  group: "g1",
};

const rig = () => {
  const host = new FakeOmoHost("/nonexistent");
  const rt = new OmoHostRuntime(host.exec, { env: {}, log: () => {} });
  return { host, rt };
};

describe("OmoHostRuntime.create model handling", () => {
  test.each([
    ["undefined", undefined],
    ["empty string", ""],
    ["spaces only", "   "],
    ["tabs and newline", "\t\n"],
  ] as const)("omits --model when spec.model is %s so omo uses its default", async (_label, model) => {
    const { host, rt } = rig();
    const spec: CreateSpec = model === undefined ? baseSpec : { ...baseSpec, model };
    const ref = await rt.create(spec);
    expect(ref).toEqual({ runtime: "omo-host", id: "00000000-0000-4000-8000-000000000001", group: "g1" });
    expect(host.calls).toEqual([["open", "--cwd", "/w", "--name", "dori/g1/fix-x"]]);
  });

  test("forwards a non-blank model verbatim and keeps omo validation for malformed values", async () => {
    const { host, rt } = rig();
    await rt.create({ ...baseSpec, model: "anthropic/claude-opus-5-5" });
    expect(host.calls).toEqual([
      ["open", "--cwd", "/w", "--model", "anthropic/claude-opus-5-5", "--name", "dori/g1/fix-x"],
    ]);

    await expect(rt.create({ ...baseSpec, model: "bad-model" })).rejects.toThrow(/Model must be provider\/id/);
    expect(host.calls.at(-1)).toEqual(["open", "--cwd", "/w", "--model", "bad-model", "--name", "dori/g1/fix-x"]);
  });
});
