import { afterEach, describe, expect, it, vi } from "vitest";
import { antigravity } from "../src/registry/antigravity";
import { copilot } from "../src/registry/copilot";
import { gh } from "../src/registry/gh";
import { opencode } from "../src/registry/opencode";
import { registry } from "../src/registry";
import { LatestResolver, resolveLatest } from "../src/scan";
import { initialSelection } from "../src/selection";
import { applyUpdates, updateExitCode, type UpdateTarget } from "../src/ui/update";
import { setHost, type Host } from "../src/utils/host";
import { primeNpmGlobalPaths } from "../src/utils/npm";
import { primeNpmScriptPolicy, type NpmScriptPolicy } from "../src/utils/npm-scripts";
import { collectPending, renderPending } from "../src/pending";
import {
  newestWingetVersion,
  wingetAvailability,
  wingetExitKind,
  wingetManifestPath,
  wingetPackageId,
  wingetPlan,
  wingetScope,
  wingetUpgradeCommand,
} from "../src/utils/winget";
import { fakeHost, win } from "./helpers";

const restores: (() => void)[] = [];
afterEach(() => {
  for (const r of restores.splice(0)) r();
  primeNpmGlobalPaths(null);
});
const use = (host: Host) => {
  restores.push(setHost(host));
  return host;
};

const home = win("C:/Users/Jane");
const local = win("C:/Users/Jane/AppData/Local");
const host = () => fakeHost({ platform: "win32", homedir: home, env: { LOCALAPPDATA: local, ProgramFiles: win("C:/Program Files") } });
const links = (bin: string) => win(`${local}/Microsoft/WinGet/Links/${bin}.exe`);
const pkgDir = (id: string, bin: string) => win(`${local}/Microsoft/WinGet/Packages/${id}_Microsoft.Winget.Source_8wekyb3d8bbwe/${bin}.exe`);

describe("winget install scope", () => {
  it("per-user: the command alias in WinGet\\Links or the package in WinGet\\Packages", () => {
    expect(wingetScope({ path: links("opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode") }, host())).toBe("user");
    expect(wingetScope({ path: pkgDir("Anomaly.OpenCode", "opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode") }, host())).toBe("user");
  });
  it("machine: %ProgramFiles%\\WinGet; anything else is unknown", () => {
    expect(wingetScope({ path: win("C:/Program Files/WinGet/Links/agy.exe"), realPath: win("C:/Program Files/WinGet/Packages/x/agy.exe") }, host())).toBe("machine");
    expect(wingetScope({ path: win("C:/tools/agy.exe"), realPath: win("C:/tools/agy.exe") }, host())).toBeNull();
  });
});

describe("winget plans", () => {
  const user = { path: links("opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode") };

  it("the documented, non-interactive upgrade command, limited to the per-user install", () => {
    expect(wingetUpgradeCommand("Anomaly.OpenCode")).toEqual([
      "winget", "upgrade", "--id", "Anomaly.OpenCode", "--exact", "--source", "winget", "--scope", "user",
      "--silent", "--accept-source-agreements", "--accept-package-agreements", "--disable-interactivity",
    ]);
  });

  it("allowlisted and per-user: automatic", async () => {
    expect(await wingetPlan(user, { id: "Anomaly.OpenCode", auto: true }, host())).toEqual({ kind: "auto", command: wingetUpgradeCommand("Anomaly.OpenCode") });
  });

  it("not on the allowlist: a command to copy", async () => {
    expect(await wingetPlan({ path: links("copilot"), realPath: pkgDir("GitHub.Copilot", "copilot") }, { id: "GitHub.Copilot", auto: false }, host())).toMatchObject({ kind: "manual", command: "winget upgrade --id GitHub.Copilot --exact --source winget" });
  });

  it("machine scope: manual and needs admin (--yes never elevates); unknown scope: manual", async () => {
    const machine = { path: win("C:/Program Files/WinGet/Links/agy.exe"), realPath: win("C:/Program Files/WinGet/Packages/Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe/agy.exe") };
    expect(await wingetPlan(machine, { id: "Google.AntigravityCLI", auto: true }, host())).toMatchObject({ kind: "manual", needsAdmin: true });
    expect((await wingetPlan({ path: win("C:/tools/agy.exe"), realPath: win("C:/tools/agy.exe") }, { id: "Google.AntigravityCLI", auto: true }, host())).kind).toBe("manual");
  });

  it("the allowlist: OpenCode, Antigravity and GitHub CLI (verified); Copilot stays manual", () => {
    expect(opencode.winget).toMatchObject({ id: "Anomaly.OpenCode", auto: true });
    expect(antigravity.winget).toEqual({ id: "Google.AntigravityCLI", auto: true });
    expect(gh.winget).toEqual({ id: "GitHub.cli", auto: true });
    expect(copilot.winget).toEqual({ id: "GitHub.Copilot", auto: false });
    expect(registry.filter((t) => t.winget?.auto).map((t) => t.id).sort()).toEqual(["antigravity", "gh", "opencode"]);
  });
});

describe("winget exit codes", () => {
  it.each([
    [-1978335189, "not-applicable"], // 0x8A15002B no applicable update (signed)
    [2316632107, "not-applicable"], // the same, unsigned
    [-1978335153, "not-applicable"], // 0x8A15004F not newer
    [-1978334975, "in-use"], // 0x8A150101 application running
    [-1978335207, "needs-admin"], // 0x8A150019 requires admin
    [1, null],
    [null, null],
  ] as const)("%s -> %s", (code, kind) => {
    expect(wingetExitKind(code)).toBe(kind);
  });
});

describe("what winget has", () => {
  it("finds the newest version folder in winget-pkgs (v-prefixed or not, sub-packages skipped)", () => {
    expect(newestWingetVersion(["v1.0.97", "v1.0.98", "v1.0.100", "Prerelease"])).toBe("1.0.100");
    expect(newestWingetVersion(["1.4.10", "1.4.9", "1.3.6"])).toBe("1.4.10");
    expect(newestWingetVersion([])).toBeNull();
    expect(wingetManifestPath("Anomaly.OpenCode")).toBe("manifests/a/Anomaly/OpenCode");
    expect(wingetManifestPath("Google.AntigravityCLI")).toBe("manifests/g/Google/AntigravityCLI");
  });

  it("waits for winget when the vendor's version isn't there yet; no opinion when unknown", async () => {
    const pkg = { id: "Anomaly.OpenCode", auto: true };
    const lagging = await wingetAvailability(pkg, "OpenCode", "1.19.3", async () => "1.19.1");
    expect(lagging?.message).toBe("OpenCode 1.19.3 isn't in winget yet (winget has 1.19.1); waiting for winget.");
    expect(lagging?.plan.kind).toBe("manual");
    expect(await wingetAvailability(pkg, "OpenCode", "1.19.3", async () => "1.19.3")).toBeNull();
    expect(await wingetAvailability(pkg, "OpenCode", "1.19.3", async () => null)).toBeNull();
  });
});

describe("a scan of a per-user winget OpenCode", () => {
  const active = { path: links("opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode"), installMethod: "winget" as const, version: "2.4.3" };
  const resolver = (wingetHas: string | null) => {
    const r = new LatestResolver(null);
    vi.spyOn(r, "get").mockResolvedValue("2.4.5");
    const getByKey = r.getByKey.bind(r);
    vi.spyOn(r, "getByKey").mockImplementation((key, fetch, trackAge, ttl) => (key.startsWith("winget:") ? Promise.resolve(wingetHas) : getByKey(key, fetch, trackAge, ttl)));
    return r;
  };

  it("winget has the latest: automatic and preselected", async () => {
    use(host());
    primeNpmGlobalPaths(null);
    const [scan] = await resolveLatest([{ tool: opencode, instances: [active] }], resolver("2.4.5"));
    expect(scan?.plan).toEqual({ kind: "auto", command: wingetUpgradeCommand("Anomaly.OpenCode") });
    expect(scan?.compatibility).toBeNull();
    expect(initialSelection([scan!], {}).ids).toEqual(["opencode"]);
  });

  it("winget is behind: update available, waiting for winget, never preselected", async () => {
    use(host());
    primeNpmGlobalPaths(null);
    const [scan] = await resolveLatest([{ tool: opencode, instances: [active] }], resolver("2.4.3"));
    expect(scan?.state).toBe("outdated");
    expect(scan?.compatibility).toContain("waiting for winget");
    expect(scan?.plan?.kind).toBe("manual");
    expect(initialSelection([scan!], { opencode: "update" }).ids).toEqual([]);
  });
});

describe("running a winget update", () => {
  it("'no applicable update' is held (waiting for winget), not a failure", async () => {
    use(host());
    const target = {
      scan: { id: "opencode", name: "OpenCode", latestVersion: "1.19.1", installedVersion: "1.19.0", state: "outdated", plan: { kind: "auto", command: wingetUpgradeCommand("Anomaly.OpenCode") } },
      tool: opencode,
      instance: { path: links("opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode"), installMethod: "winget" },
    } as unknown as UpdateTarget;
    const outcome = await applyUpdates([target], null, async () => ({ code: 2316632107, output: "No available upgrade found." }));
    expect(outcome).toMatchObject({ held: 1, failed: 0, updated: 0 });
    expect(updateExitCode(outcome, 0)).toBe(0);
  });
});
describe("OpenCode 1's removed winget package (SST.opencode)", () => {
  const old = { path: links("opencode"), realPath: pkgDir("SST.opencode", "opencode"), version: "1.19.4" };
  const moved = "winget uninstall --id SST.opencode --exact; if ($?) { npm install -g opencode-ai@latest }";

  it("reads the package ID from the WinGet\\Packages folder", () => {
    expect(wingetPackageId(old, host())).toBe("SST.opencode");
    expect(wingetPackageId({ path: links("opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode") }, host())).toBe("Anomaly.OpenCode");
    expect(wingetPackageId({ path: win("C:/Program Files/WinGet/Links/opencode.exe"), realPath: win("C:/Program Files/WinGet/Packages/SST.opencode_Microsoft.Winget.Source_8wekyb3d8bbwe/opencode.exe") }, host())).toBe("SST.opencode");
    expect(wingetPackageId({ path: links("opencode"), realPath: links("opencode") }, host())).toBeNull();
    expect(wingetPackageId({ path: win("C:/tools/opencode.exe"), realPath: win("C:/tools/opencode.exe") }, host())).toBeNull();
  });

  it("an old install: a command to copy that stays on OpenCode 1 (PowerShell 5.1-safe), never an automatic winget upgrade", async () => {
    const plan = await wingetPlan(old, opencode.winget!, host());
    expect(plan).toEqual({ kind: "manual", command: moved, reason: expect.stringContaining("OpenCode 1's winget package (SST.opencode) was removed from winget, so winget can't update it.") });
    expect(plan.kind === "manual" && plan.reason).toContain("https://opencode.ai/docs/migrate-v1");
    expect(plan.kind === "manual" && plan.command).not.toContain("&&");
  });

  it("an old install whose package folder can't be seen: told apart by its OpenCode 1 version", async () => {
    const linkOnly = { path: links("opencode"), realPath: links("opencode") };
    expect(await wingetPlan({ ...linkOnly, version: "1.19.4" }, opencode.winget!, host())).toMatchObject({ kind: "manual", command: moved });
    expect(await wingetPlan({ ...linkOnly, version: "2.4.3" }, opencode.winget!, host())).toEqual({ kind: "auto", command: wingetUpgradeCommand("Anomaly.OpenCode") });
  });

  it("an old machine-wide install: the same command, needs admin", async () => {
    const machine = { path: win("C:/Program Files/WinGet/Links/opencode.exe"), realPath: win("C:/Program Files/WinGet/Packages/SST.opencode_Microsoft.Winget.Source_8wekyb3d8bbwe/opencode.exe"), version: "1.19.4" };
    expect(await wingetPlan(machine, opencode.winget!, host())).toMatchObject({ kind: "manual", command: moved, needsAdmin: true });
  });

  it("a new install (Anomaly.OpenCode, OpenCode 2): automatic, per-user", async () => {
    const current = { path: links("opencode"), realPath: pkgDir("Anomaly.OpenCode", "opencode"), version: "2.4.3" };
    expect(await wingetPlan(current, opencode.winget!, host())).toEqual({ kind: "auto", command: wingetUpgradeCommand("Anomaly.OpenCode") });
  });

  it("installed as some other package ID: never an upgrade with this ID", async () => {
    const other = { path: links("agy"), realPath: pkgDir("Google.Antigravity", "agy") };
    expect(await wingetPlan(other, { id: "Google.AntigravityCLI", auto: true }, host())).toEqual({
      kind: "manual",
      command: "winget upgrade --id Google.Antigravity --exact --source winget",
      reason: "Installed with winget as Google.Antigravity, not Google.AntigravityCLI; let winget manage the upgrade.",
    });
  });

  describe("the npm part follows npm's install-script rules (opencode-ai needs its postinstall)", () => {
    const policy = (p: Partial<NpmScriptPolicy>): NpmScriptPolicy => ({ version: "12.2.1", allowScripts: [], ignoreScripts: false, allowAll: false, ...p });

    it("npm 12: --allow-scripts with the user's list plus opencode-ai, quoted for PowerShell", async () => {
      primeNpmScriptPolicy(policy({ allowScripts: ["esbuild", "@anthropic-ai/claude-code"] }));
      expect(await wingetPlan(old, opencode.winget!, host())).toMatchObject({
        kind: "manual",
        command: 'winget uninstall --id SST.opencode --exact; if ($?) { npm install -g "--allow-scripts=esbuild,@anthropic-ai/claude-code,opencode-ai" opencode-ai@latest }',
      });
      primeNpmScriptPolicy(policy({}));
      expect(await wingetPlan(old, opencode.winget!, host())).toMatchObject({
        command: "winget uninstall --id SST.opencode --exact; if ($?) { npm install -g --allow-scripts=opencode-ai opencode-ai@latest }",
      });
    });

    it("npm 11.16 knows the flag; older npm (no flag, scripts run anyway): a plain install", async () => {
      primeNpmScriptPolicy(policy({ version: "11.16.0" }));
      expect(await wingetPlan(old, opencode.winget!, host())).toMatchObject({ command: "winget uninstall --id SST.opencode --exact; if ($?) { npm install -g --allow-scripts=opencode-ai opencode-ai@latest }" });
      primeNpmScriptPolicy(policy({ version: "11.15.0" }));
      expect(await wingetPlan(old, opencode.winget!, host())).toMatchObject({ command: moved });
      primeNpmScriptPolicy(policy({ version: "10.9.2" }));
      expect(await wingetPlan(old, opencode.winget!, host())).toMatchObject({ command: moved });
    });

    it("ignore-scripts=true: never overridden in the config, allowed once in the command, and said so", async () => {
      primeNpmScriptPolicy(policy({ ignoreScripts: true, allowScripts: ["esbuild"] }));
      const plan = await wingetPlan(old, opencode.winget!, host());
      expect(plan).toMatchObject({
        kind: "manual",
        command: 'winget uninstall --id SST.opencode --exact; if ($?) { npm install -g --ignore-scripts=false "--allow-scripts=esbuild,opencode-ai" opencode-ai@latest }',
      });
      expect(plan.kind === "manual" && plan.reason).toContain("Your npm config turns install scripts off (ignore-scripts=true), and opencode-ai needs its install script (it puts the native opencode binary in place); this allows it once.");
    });

    it("dangerously-allow-all-scripts: scripts run anyway, no flag", async () => {
      primeNpmScriptPolicy(policy({ allowAll: true }));
      expect(await wingetPlan(old, opencode.winget!, host())).toMatchObject({ command: moved });
    });

    it("Still to do: the context line says PowerShell (if ($?) is PowerShell-only)", async () => {
      const plan = await wingetPlan(old, opencode.winget!, host());
      const scan = { id: "opencode", name: "OpenCode", plan, needsAdmin: false, state: "outdated", updateAvailable: true, compatibility: null } as never;
      const [item] = collectPending([scan]);
      expect(item?.shell).toBe("powershell");
      expect(renderPending([item!])).toContain("# OpenCode (PowerShell)");
    });
  });

  it("a scan of an outdated old install: compared with OpenCode 1, the command to copy, no winget lookup", async () => {
    use(host());
    primeNpmGlobalPaths(null);
    const r = new LatestResolver(null);
    const get = vi.spyOn(r, "get").mockResolvedValue("1.19.6");
    const getByKey = vi.spyOn(r, "getByKey");
    const [scan] = await resolveLatest([{ tool: opencode, instances: [{ ...old, installMethod: "winget" as const }] }], r);
    expect(get).toHaveBeenCalledWith(opencode, "winget", "1.19.4");
    expect(opencode.latestChannel?.("winget", "1.19.4")).toBe("v1");
    expect(scan?.state).toBe("outdated");
    expect(scan?.plan).toMatchObject({ kind: "manual", command: moved });
    expect(scan?.compatibility).toBeNull();
    expect(getByKey.mock.calls.some(([key]) => String(key).startsWith("winget:"))).toBe(false);
  });
});
