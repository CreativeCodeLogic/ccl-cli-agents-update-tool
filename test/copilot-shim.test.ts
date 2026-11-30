import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecResult } from "../src/utils/exec";

// What `copilot --version` prints, per binary path (default: VS Code's install prompt).
const { runs, outputs } = vi.hoisted(() => ({ runs: [] as { command: string; args: string[] }[], outputs: new Map<string, ExecResult>() }));
vi.mock("../src/utils/exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/exec")>()),
  exec: async (command: string, args: string[]) => {
    runs.push({ command, args });
    return outputs.get(command) ?? { ok: false, code: 1, stdout: PROMPT, stderr: "" };
  },
}));

// VS Code's copilot-shim with no Copilot CLI installed (Windows, 2026-11), stdin closed.
const PROMPT = [
  "GitHub Copilot CLI is not installed.",
  "Installation instructions: https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
  "Install GitHub Copilot CLI? [y/N] ",
].join("\n");

vi.resetModules();
const { copilot, isCopilotCli, isInstallPrompt } = await import("../src/registry/copilot");
const { detectAll } = await import("../src/scan");
const { setHost } = await import("../src/utils/host");
const { primeNpmGlobalPaths } = await import("../src/utils/npm");
const { fakeHost, win } = await import("./helpers");

const home = "C:/Users/Jane Doe";
const localAppData = `${home}/AppData/Local`;
const windows = (files: string[] = [], pathDirs: string[] = []) =>
  fakeHost({
    platform: "win32",
    homedir: win(home),
    env: { PATH: pathDirs.map(win).join(";"), PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    files: files.map(win),
  });

let restore = () => {};
const use = (host: ReturnType<typeof fakeHost>) => {
  restore();
  restore = setHost(host);
  primeNpmGlobalPaths({ prefix: win(`${home}/AppData/Roaming/npm`), root: win(`${home}/AppData/Roaming/npm/node_modules`) });
};
beforeEach(() => {
  runs.length = 0;
  outputs.clear();
  use(windows());
});
afterEach(() => restore());

const shims = [
  ["VS Code (user install)", `${localAppData}/Programs/Microsoft VS Code/bin/copilot-shim/copilot.exe`],
  ["VS Code (system install)", "C:/Program Files/Microsoft VS Code/bin/copilot-shim/copilot.exe"],
  ["VS Code Insiders (user install)", `${localAppData}/Programs/Microsoft VS Code Insiders/bin/copilot-shim/copilot.exe`],
  ["VS Code Insiders (system install)", "C:/Program Files/Microsoft VS Code Insiders/bin/copilot-shim/copilot.exe"],
  ["the copilot script next to it", `${localAppData}/Programs/Microsoft VS Code/bin/copilot-shim/copilot`],
  ["a launcher directly in VS Code's bin", `${localAppData}/Programs/Microsoft VS Code/bin/copilot.cmd`],
  ["the Copilot Chat extension's launcher", `${home}/AppData/Roaming/Code/User/globalStorage/github.copilot-chat/copilotCli/copilot.bat`],
] as const;

describe("VS Code's copilot launchers are not the Copilot CLI", () => {
  it.each(shims)("%s: ignored by path, never run", async (_label, file) => {
    const p = win(file);
    expect(isCopilotCli({ path: p, realPath: p })).toBe(false);
    expect(await copilot.identify({ path: p, realPath: p })).toBe(false);
    expect(runs).toEqual([]);
  });

  it("also on macOS and Linux", async () => {
    use(fakeHost({ platform: "darwin", homedir: "/Users/jane" }));
    const mac = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/copilot-shim/copilot";
    expect(await copilot.identify({ path: mac, realPath: mac })).toBe(false);
    use(fakeHost({ platform: "linux", homedir: "/home/jane" }));
    const linux = "/usr/share/code/bin/copilot-shim/copilot";
    expect(await copilot.identify({ path: linux, realPath: linux })).toBe(false);
    expect(runs).toEqual([]);
  });

  it("keeps real installs (npm, winget, install script, a user's own bin folder)", () => {
    for (const p of [
      win(`${home}/AppData/Roaming/npm/copilot.cmd`),
      win(`${localAppData}/Microsoft/WinGet/Links/copilot.exe`),
      "/home/jane/.local/bin/copilot",
      "/home/jane/code/bin/copilot",
    ]) {
      expect(isCopilotCli({ path: p, realPath: p }), p).toBe(true);
    }
  });
});

describe("fallback: a copilot that asks to install Copilot CLI is not installed", () => {
  it("recognizes the install prompt, and not a version", () => {
    expect(isInstallPrompt(PROMPT)).toBe(true);
    expect(isInstallPrompt("Install GitHub Copilot CLI? [y/N]")).toBe(true);
    expect(isInstallPrompt("Installation instructions: https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli")).toBe(true);
    expect(isInstallPrompt("1.0.98\nCommit: 3f2a1bc")).toBe(false);
    expect(isInstallPrompt("GitHub Copilot CLI 1.0.98")).toBe(false);
  });

  it("an unknown launcher elsewhere on PATH that prompts: not claimed", async () => {
    const p = win("C:/Tools/launchers/copilot.exe");
    expect(await copilot.identify({ path: p, realPath: p })).toBe(false);
    expect(runs).toEqual([{ command: p, args: ["--version"] }]);
  });

  it("a real copy that prints a version: claimed, and run only once per scan", async () => {
    const p = win(`${localAppData}/Microsoft/WinGet/Links/copilot.exe`);
    outputs.set(p, { ok: true, code: 0, stdout: "1.0.98\nCommit: 3f2a1bc\n", stderr: "" });
    const i = { path: p, realPath: p, installMethod: "winget" as const };
    expect(await copilot.identify(i)).toBe(true);
    expect(await copilot.getInstalledVersion(i)).toBe("1.0.98");
    expect(runs).toHaveLength(1);
    // The re-check after an update asks the binary again.
    outputs.set(p, { ok: true, code: 0, stdout: "1.0.99\n", stderr: "" });
    expect(await copilot.getInstalledVersion(i)).toBe("1.0.99");
    expect(runs).toHaveLength(2);
  });
});

describe("a scan with VS Code's shim on PATH", () => {
  const shimDir = `${localAppData}/Programs/Microsoft VS Code/bin/copilot-shim`;
  const npmDir = `${home}/AppData/Roaming/npm`;

  it("shows Copilot CLI as not installed when only the shim is there", async () => {
    use(windows([`${shimDir}/copilot.exe`], [shimDir]));
    const [detection] = await detectAll([copilot]);
    expect(detection!.instances).toEqual([]);
  });

  it("finds the real CLI behind it, and lists no hidden shim copy", async () => {
    use(windows([`${shimDir}/copilot.exe`, `${npmDir}/copilot.cmd`], [shimDir, npmDir]));
    outputs.set(win(`${npmDir}/copilot.cmd`), { ok: true, code: 0, stdout: "1.0.98\n", stderr: "" });
    const [detection] = await detectAll([copilot]);
    expect(detection!.instances.map((i) => i.path)).toEqual([win(`${npmDir}/copilot.cmd`)]);
  });
});
