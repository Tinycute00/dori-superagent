import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backlogAdd } from "../src/backlog.ts";
import { main } from "../src/cli.ts";
import { status, up } from "../src/cli-up.ts";
import { dutyTick } from "../src/duty.ts";
import { defaultDeps, laneDoriCmd } from "../src/harness.ts";
import { send } from "../src/inbox.ts";
import { done, ready, startLane } from "../src/lanes.ts";
import { HOUR, loopTick } from "../src/loop.ts";
import { groupId } from "../src/runtime/group.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import { ConfigError } from "../src/runtime/select.ts";
import type { RuntimeKind, SessionRuntime } from "../src/runtime/types.ts";
import { World, href } from "./fake.ts";
import { SOCKET } from "./fake-omo-host.ts";
import { captureIo } from "./inbox-setup.ts";

const withEnv = async (vars: Record<string, string | undefined>, run: () => Promise<void>) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    await run();
  } finally {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
};

function setup(opts: { runtime?: "herdr" | "hc"; laneRuntime?: RuntimeKind } = { laneRuntime: "omo-host" }) {
  const w = new World();
  const d = w.deps(opts);
  const lead = w.addPane("w1:p1", "idle");
  d.store.setRole("lead", href("w1:p1"));
  const brief = join(d.store.root, "brief.md");
  writeFileSync(brief, "Fix the flaky test.");
  return { w, d, lead, brief };
}

describe("Runtimes.lane and laneDoriCmd", () => {
  test("Runtimes.lane uses selectedLane without resolving default, and falls back to default when unset", () => {
    let defaultReads = 0;
    const make = (kind: RuntimeKind): SessionRuntime => ({ kind }) as unknown as SessionRuntime;
    const hosted = new Runtimes(
      () => {
        defaultReads += 1;
        return "hc";
      },
      make,
      () => "omo-host",
    );
    expect(hosted.lane.kind).toBe("omo-host");
    expect(defaultReads).toBe(0);
    const fallback = new Runtimes(
      () => {
        defaultReads += 1;
        return "hc";
      },
      make,
      () => undefined,
    );
    expect(fallback.lane.kind).toBe("hc");
    expect(defaultReads).toBe(1);
  });

  test("laneDoriCmd leaves terminal runtimes alone and carries missing DORI_HOME/DORI_LANE via env on omo-host", async () => {
    const store = { root: "/tmp/dori home" } as Parameters<typeof laneDoriCmd>[0]["store"];
    expect(laneDoriCmd({ doriCmd: "dori", store }, "fix-a", "herdr")).toBe("dori");
    expect(laneDoriCmd({ doriCmd: "dori", store }, "fix-a", "hc")).toBe("dori");
    expect(laneDoriCmd({ doriCmd: "dori", store }, "fix-a", "omo-host")).toBe(
      "env DORI_HOME='/tmp/dori home' DORI_LANE='fix-a' dori",
    );
    const withHome = laneDoriCmd(
      { doriCmd: 'DORI_HOME=\'/tmp/dori home\' sh -c \'printf "%s|%s" "$DORI_HOME" "$DORI_LANE"\'', store },
      "fix-a",
      "omo-host",
    );
    expect(withHome).toStartWith("env DORI_LANE='fix-a' DORI_HOME='/tmp/dori home' ");
    const proc = Bun.spawn(["sh", "-c", withHome], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out).toBe("/tmp/dori home|fix-a");
  });

  test("defaultDeps reads laneRuntime from config.json and DORI_LANE_RUNTIME without requiring a terminal runtime", async () => {
    const dir = new World().deps().store.root;
    writeFileSync(join(dir, "config.json"), JSON.stringify({ laneRuntime: "omo-host" }));
    await withEnv(
      {
        DORI_HOME: dir,
        DORI_RUNTIME: undefined,
        DORI_LANE_RUNTIME: undefined,
        HC_TERMINAL_ID: undefined,
        HERDR_PANE_ID: undefined,
        PATH: "",
      },
      async () => {
        const d = defaultDeps();
        expect(d.laneChoice()).toEqual({ kind: "omo-host", source: "config" });
        expect(d.runtimes.lane.kind).toBe("omo-host");
      },
    );
    await withEnv({ DORI_HOME: dir, DORI_LANE_RUNTIME: "hc" }, async () => {
      const d = defaultDeps();
      expect(d.laneChoice()).toEqual({ kind: "hc", source: "env" });
      expect(d.runtimes.lane.kind).toBe("hc");
    });
  });
});

describe("harness lanes on omo-host", () => {
  test("startLane opens an omo-host session with empty env, raw kickoff prompt, group scoping and env-bearing footer", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await (async () => {
      let opened!: Awaited<ReturnType<typeof startLane>>;
      await withEnv({ HERDR_PANE_ID: "w9:p9", HERDR_WORKSPACE_ID: "w9", HC_TERMINAL_ID: undefined }, async () => {
        opened = await startLane(d, "fix-host", brief);
      });
      return opened;
    })();
    const id = lane.sessionRef.id;
    expect(lane.sessionRef).toEqual({ runtime: "omo-host", id, group: groupId(d.store.root) });
    expect(w.omoHost.calls).toEqual([
      ["open", "--cwd", lane.cwd, "--name", `dori/${groupId(d.store.root)}/fix-host`],
      ["prompt", id, `Read your brief at ${lane.brief} and execute it. Your lane key is fix-host.`],
    ]);
    expect(w.calls.some((c) => c.cmd === "herdr" && c.argv[0] === "tab")).toBe(false);
    const briefText = await Bun.file(lane.brief).text();
    expect(briefText).toContain(`env DORI_HOME='${d.store.root}' DORI_LANE='fix-host' dori ready fix-host --text`);
    expect(lead.received).toEqual([`[START fix-host] lane opened in omo-host:${id}`]);
  });

  test("startLane closes the opened host session if its first prompt fails and leaves no lane record", async () => {
    const { w, d, brief } = setup();
    w.omoHost.refuseNext.set("prompt", "transport_gone");
    await expect(startLane(d, "broken-start", brief)).rejects.toThrow(/transport_gone/);
    expect(d.store.lane("broken-start")).toBeUndefined();
    expect(w.omoHost.calls.map((c) => c[0])).toEqual(["open", "prompt", "close"]);
  });

  test("send, inbox file round-trip, duty flush, nudge and lost detection work on omo-host lanes", async () => {
    const { w, d, lead, brief } = setup();
    const lane = await startLane(d, "host-work", brief);
    const id = lane.sessionRef.id;
    const sess = w.omoHost.sessions.get(id)!;
    expect(await send(d, "host-work", "check edge case", "lead")).toBe("QUEUED");
    expect(d.store.inboxPath(lane.sessionRef)).toEndWith(`/omo-host--${id}.jsonl`);
    expect(d.store.inboxPanes()).toEqual([{ runtime: "omo-host", id }]);

    sess.state["isStreaming"] = false;
    expect(await dutyTick(d)).toContainEqual({ pane: `omo-host:${id}`, action: "flushed" });
    expect(d.store.inboxPanes()).toEqual([]);
    expect(w.omoHost.calls.filter((c) => c[0] === "prompt").at(-1)).toEqual(["prompt", id, "check edge case"]);

    sess.state["isStreaming"] = false;
    w.clock += 11 * 60_000;
    expect(await dutyTick(d)).toContainEqual({ lane: "host-work", action: "nudge-1" });
    const nudge = w.omoHost.calls.filter((c) => c[0] === "prompt").at(-1)!;
    expect(nudge[2]).toContain(`env DORI_HOME='${d.store.root}' DORI_LANE='host-work' dori ready host-work`);

    w.omoHost.sessions.delete(id);
    expect(await dutyTick(d)).toContainEqual({ lane: "host-work", action: "lost" });
    expect(d.store.lane("host-work")?.status).toBe("lost");
    expect(lead.received.at(-1)).toContain(`[LOST host-work] pane omo-host:${id} closed without a final answer`);
  });

  test("ready and done refuse while working, then close the host session when idle", async () => {
    const { w, d, brief } = setup();
    const lane = await startLane(d, "host-done", brief);
    const id = lane.sessionRef.id;
    await ready(d, "host-done", "all fixed", ["https://github.com/o/r/pull/1"]);
    await expect(done(d, "host-done")).rejects.toThrow("is working");
    w.omoHost.sessions.get(id)!.state["isStreaming"] = false;
    await done(d, "host-done");
    expect(w.omoHost.calls.at(-1)).toEqual(["close", id]);
    expect(d.store.lane("host-done")?.status).toBe("done");
  });

  test("hourly loop starts backlog items on omo-host, audits vanished host sessions, and records start failures", async () => {
    const { w, d, brief } = setup();
    backlogAdd(d, "bg-one", brief, { cwd: d.store.root, priority: 1 });
    backlogAdd(d, "bg-two", brief, { cwd: d.store.root, priority: 5 });
    const run = await loopTick(d, { force: true, maxStarts: 1 });
    expect(run.started).toEqual(["bg-one (p1)"]);
    const startedLane = d.store.lane("bg-one")!;
    expect(startedLane.sessionRef.runtime).toBe("omo-host");
    expect(w.omoHost.calls.map((c) => c[0])).toEqual(["open", "prompt"]);

    w.omoHost.sessions.delete(startedLane.sessionRef.id);
    w.omoHost.refuseNext.set("open", "host_down");
    w.clock += HOUR;
    const next = await loopTick(d, { maxStarts: 1 });
    expect(next.findings).toContain(`bg-one pane omo-host:${startedLane.sessionRef.id} is gone`);
    expect(next.findings.some((f) => f.startsWith("start bg-two failed:") && f.includes("host_down"))).toBe(true);
    expect(d.store.item("bg-two")?.startFailures).toBe(1);
  });

  test("dori up stays on terminal runtime while dori status prints LANE_RUNTIME and dori role accepts omo-host", async () => {
    const { w, d } = setup({ runtime: "hc", laneRuntime: "omo-host" });
    await captureIo(async () => {
      await up(d, d.store.root);
      return 0;
    });
    expect(w.omoHost.calls).toEqual([]);
    expect(w.hc.calls.filter((c) => c[0] === "run")).toHaveLength(4);

    const { out } = await captureIo(async () => {
      status(d);
      return 0;
    });
    expect(out.split("\n").slice(0, 2)).toEqual(["RUNTIME hc (from config)", "LANE_RUNTIME omo-host (from config)"]);

    const bad = {
      ...d,
      laneChoice: () => {
        throw new ConfigError("bad laneRuntime");
      },
    };
    const printed: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => printed.push(a.join(" "));
    try {
      expect(() => status(bad)).toThrow(ConfigError);
    } finally {
      console.log = origLog;
    }
    expect(printed).toEqual([]);

    const hostId = "01a1f6ab-7887-758f-95b1-7bff93e12f0e";
    await captureIo(() => main(["role", "lead", `omo-host:${hostId}`], d));
    expect(d.store.roles().lead).toEqual({ runtime: "omo-host", id: hostId });
    await withEnv({ SENPI_RPC_HOST_PUBLIC_SOCKET: SOCKET, PI_SESSION_ID: hostId }, async () => {
      await captureIo(() => main(["role", "duty"], d));
    });
    expect(d.store.roles().duty).toEqual({ runtime: "omo-host", id: hostId });
  });
});
