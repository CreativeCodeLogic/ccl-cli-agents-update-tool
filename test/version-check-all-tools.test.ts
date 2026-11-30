import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every process a check starts, recorded: a child that never answers and
// never exits until it is killed (the worst case: a launcher waiting at a prompt).
interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: null;
  killed: boolean;
  kill: () => void;
}
// vi.mock factories are hoisted above this module's own variables: share state through vi.hoisted.
const { spawned } = vi.hoisted(() => ({ spawned: [] as { command: string; args: string[]; stdin: unknown; child: FakeChild }[] }));

vi.mock("cross-spawn", () => ({
  default: (command: string, args: string[], options: { stdio?: unknown[] }) => {
    const stream = (): EventEmitter => {
      const s = new EventEmitter();
      return Object.assign(s, { setEncoding: () => s });
    };
    const child = Object.assign(new EventEmitter(), {
      stdout: stream(),
      stderr: stream(),
      stdin: null,
      killed: false,
      kill() {
        child.killed = true;
        queueMicrotask(() => child.emit("close", null));
      },
    }) as FakeChild;
    spawned.push({ command, args, stdin: options.stdio?.[0], child });
    return child;
  },
}));

// test/setup.ts already loaded exec.ts with the real cross-spawn: load fresh copies that see the mock.
vi.resetModules();
const { registry } = await import("../src/registry/index");
const { selfTool } = await import("../src/selfupdate");
const { binaryRuns } = await import("../src/utils/exec");
const { setHost } = await import("../src/utils/host");
const { primeNpmGlobalPaths } = await import("../src/utils/npm");
const { fakeHost } = await import("./helpers");

let restore = () => {};
beforeEach(() => {
  spawned.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // A machine where nothing has a package.json to read: every check falls back to running the binary.
  restore = setHost(fakeHost({ platform: "linux", homedir: "/home/jane", env: { PATH: "/opt/x/bin" } }));
  primeNpmGlobalPaths({ prefix: "/usr/local", root: "/usr/local/lib/node_modules" });
});
afterEach(() => {
  vi.useRealTimers();
  restore();
  primeNpmGlobalPaths(null);
});

/** Let pending checks reach their timeouts; true once every promise settled. */
async function settle(promises: Promise<unknown>[]): Promise<boolean> {
  let done = 0;
  for (const p of promises) void p.then(() => done++, () => done++);
  for (let i = 0; i < 600 && done < promises.length; i++) await vi.advanceTimersByTimeAsync(1_000);
  return done === promises.length;
}

describe("no version check can hang on a prompting binary", () => {
  it("every tool's identify and installed-version check: no stdin, killed at a timeout", async () => {
    const checks: Promise<unknown>[] = [];
    for (const tool of [...registry, selfTool]) {
      for (const method of ["npm", "native", "brew", "unknown"] as const) {
        const bin = `/opt/x/bin/${tool.binNames[0]}`;
        const instance = { path: bin, realPath: bin, installMethod: method };
        checks.push(Promise.resolve(tool.getInstalledVersion(instance)));
        if (tool.identify) checks.push(Promise.resolve(tool.identify({ path: bin, realPath: bin })));
      }
    }
    checks.push(binaryRuns("/opt/x/bin/claude"));

    expect(await settle(checks)).toBe(true);
    expect(spawned.length).toBeGreaterThan(registry.length);
    for (const s of spawned) {
      expect({ command: s.command, args: s.args, stdin: s.stdin }).toEqual({ command: s.command, args: s.args, stdin: "ignore" });
      expect(s.child.killed, `${s.command} ${s.args.join(" ")} was not killed`).toBe(true);
    }
  });
});
