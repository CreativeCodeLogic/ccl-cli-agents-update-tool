import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exec } from "../src/utils/exec";
import { versionFromCommand } from "../src/registry/shared";

// A version check must never wait for the user: a launcher that asks
// "Install GitHub Copilot CLI? [y/N]" (VS Code's copilot-shim) must get no
// stdin to read from, and anything that still doesn't exit must be killed.
// Real child processes (this Node.js), so this holds on every CI OS.
const node = process.execPath;

describe("version checks run with no stdin and a timeout", () => {
  it("the child's stdin is closed: a read ends at once", async () => {
    const res = await exec(node, ["-e", "process.stdin.on('data', () => {}); process.stdin.on('end', () => console.log('stdin closed'))"], 10_000);
    expect(res.ok).toBe(true);
    expect(res.stdout.trim()).toBe("stdin closed");
  });

  it("a binary that prompts for an answer gets EOF instead of hanging", async () => {
    const prompt = [
      "process.stdout.write('Installation instructions: https://docs.github.com/copilot/install-copilot-cli\\nInstall GitHub Copilot CLI? [y/N] ');",
      "process.stdin.on('data', () => process.exit(0));",
      "process.stdin.on('end', () => process.exit(1));",
    ].join("");
    const started = Date.now();
    const res = await exec(node, ["-e", prompt], 10_000);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("Install GitHub Copilot CLI?");
  });

  it("a binary that never exits is killed at the timeout", async () => {
    const started = Date.now();
    const res = await exec(node, ["-e", "setInterval(() => {}, 1000)"], 500);
    expect(res).toMatchObject({ ok: false, code: null });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("versionFromCommand passes its timeout on and treats a killed binary as unknown", async () => {
    expect(await versionFromCommand(node, ["-e", "console.log('1.2.3'); setInterval(() => {}, 1000)"], 500)).toBeNull();
    expect(await versionFromCommand(node, ["-e", "console.log('v1.2.3')"])).toBe("1.2.3");
  });
});

describe("every process CCL CAUT starts for a check goes through exec()", () => {
  const src = join(__dirname, "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
  const rel = (f: string) => f.slice(src.length + 1).split("\\").join("/");
  const sources = files(src).map((f) => ({ file: rel(f), text: readFileSync(f, "utf8") }));

  it("only exec.ts spawns (plus the detached, stdin-less browser opener)", () => {
    const spawning = sources.filter((s) => /from "(?:node:)?child_process"|from "cross-spawn"/.test(s.text)).map((s) => s.file);
    expect(spawning.sort()).toEqual(["utils/exec.ts", "whatsnew/popup.ts"]);
    expect(sources.find((s) => s.file === "whatsnew/popup.ts")!.text).toMatch(/spawn\([^)]*stdio: "ignore"/);
  });

  it("exec() ignores stdin unless given input, and always arms a timeout", () => {
    const text = sources.find((s) => s.file === "utils/exec.ts")!.text;
    expect(text).toMatch(/export function exec\(command: string, args: string\[\], timeoutMs = \d[\d_]*, input\?: string\)/);
    expect(text).toContain('stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"]');
  });

  it("the runners that keep stdin attached (execTee, execCapture) are only used for updates", () => {
    const users = sources.filter((s) => s.file !== "utils/exec.ts" && /\bexec(?:Tee|Capture)\b/.test(s.text)).map((s) => s.file);
    expect(users).toEqual(["ui/update.ts"]);
  });
});
