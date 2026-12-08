import semver from "semver";
import type { BinaryInstance, Compatibility, KeyedLookup, UpdatePlan } from "../types";
import { authorizedGithubGet } from "./github";
import { envVar, pathFor, type Host } from "./host";
import { allowScriptsFlag, getNpmScriptPolicy, NPM_SCRIPT_NEEDED, npmScriptArgs } from "./npm-scripts";
import { isInside } from "./paths";
import { commandLine } from "./quote";

/*
 * winget (Windows Package Manager). Updates run automatically only for tools on
 * the allowlist (ToolDescriptor.winget.auto: a real silent upgrade from an older
 * to a newer version passed), and only for per-user installs: machine-scope
 * installs need elevation, which ccl-caut never does.
 *
 * Flags (https://learn.microsoft.com/en-us/windows/package-manager/winget/upgrade):
 *   --id <Id> --exact          this package only (exact, case-sensitive match)
 *   --source winget            the community repository, not the Microsoft Store
 *   --scope user               the per-user install only (never the machine-wide one)
 *   --silent                   the installer runs silently
 *   --accept-source-agreements / --accept-package-agreements   no agreement prompts
 *   --disable-interactivity    no interactive prompts at all
 * Return codes (https://github.com/microsoft/winget-cli/blob/master/doc/windows/package-manager/winget/returnCodes.md).
 */

export interface WingetPackage {
  /** winget package identifier, e.g. GitHub.Copilot. */
  id: string;
  /** On the allowlist: a real silent upgrade was verified (see docs). */
  auto: boolean;
  /**
   * Earlier package IDs that winget no longer offers. An install under one of
   * them (its WinGet\Packages folder, or a version in `versions` when the folder
   * can't be seen) gets this manual plan: winget can't update it.
   */
  retired?: readonly RetiredWingetPackage[];
}

export interface RetiredWingetPackage {
  id: string;
  /** semver range of the versions only the retired package installed (e.g. "<2"), used when the package folder is unknown. */
  versions?: string;
  /** The npm package that replaces it: `winget uninstall` it, then `npm install -g` this (PowerShell). */
  npmPackage: string;
  reason: string;
}

/**
 * The command for an install of a retired package: uninstall it, then install
 * the npm package with the npm on PATH, with the same install-script handling
 * as every npm plan (--allow-scripts keeping the user's list on npm 11.16+,
 * ignore-scripts=true allowed once, never overridden). PowerShell only:
 * `if ($?)` runs the install only after a successful uninstall (5.1 has no &&).
 */
export async function retiredWingetPlan(retired: RetiredWingetPackage, machine: boolean): Promise<UpdatePlan> {
  const pkg = retired.npmPackage;
  const policy = await getNpmScriptPolicy();
  const scripts = npmScriptArgs(pkg, "latest", policy);
  const flags = scripts.kind === "denied" ? ["--ignore-scripts=false", allowScriptsFlag([pkg], policy)] : scripts.args;
  const install = commandLine(["npm", "install", "-g", ...flags, `${pkg}@latest`], "win32");
  const denied = scripts.kind === "denied" ? ` Your npm config turns install scripts off (ignore-scripts=true), and ${pkg} needs its install script (it ${NPM_SCRIPT_NEEDED[pkg]}); this allows it once.` : "";
  return {
    kind: "manual",
    command: `${commandLine(["winget", "uninstall", "--id", retired.id, "--exact"], "win32")}; if ($?) { ${install} }`,
    reason: `${retired.reason}${denied}`,
    ...(machine ? { needsAdmin: true } : {}),
  };
}

export function wingetUpgradeCommand(id: string): string[] {
  return ["winget", "upgrade", "--id", id, "--exact", "--source", "winget", "--scope", "user", "--silent", "--accept-source-agreements", "--accept-package-agreements", "--disable-interactivity"];
}

/**
 * Install scope from where winget put the package: per-user portable packages
 * and their command aliases live in %LOCALAPPDATA%\Microsoft\WinGet, machine-scope
 * portable packages in %ProgramFiles%\WinGet. Anything else: unknown (null).
 */
export function wingetScope(instance: Pick<BinaryInstance, "path" | "realPath">, host: Host): "user" | "machine" | null {
  const path = pathFor(host.platform);
  const local = envVar(host, "LOCALAPPDATA") ?? path.join(host.homedir, "AppData", "Local");
  const programFiles = envVar(host, "ProgramFiles");
  const inside = (dir: string | undefined) => Boolean(dir) && [instance.path, instance.realPath].some((p) => isInside(p, dir!, host.platform));
  if (inside(path.join(local, "Microsoft", "WinGet"))) return "user";
  if (programFiles && inside(path.join(programFiles, "WinGet"))) return "machine";
  return null;
}

/**
 * The package ID from the WinGet\Packages folder a portable package lives in
 * (<Id>_<Source>_<hash>, e.g. SST.opencode_Microsoft.Winget.Source_8wekyb3d8bbwe), or null.
 */
export function wingetPackageId(instance: Pick<BinaryInstance, "path" | "realPath">, host: Host): string | null {
  const path = pathFor(host.platform);
  const local = envVar(host, "LOCALAPPDATA") ?? path.join(host.homedir, "AppData", "Local");
  const programFiles = envVar(host, "ProgramFiles");
  const roots = [path.join(local, "Microsoft", "WinGet", "Packages"), ...(programFiles ? [path.join(programFiles, "WinGet", "Packages")] : [])];
  for (const p of [instance.realPath, instance.path]) {
    for (const root of roots) {
      if (!isInside(p, root, host.platform)) continue;
      const folder = path.relative(root, p).split(/[\\/]/)[0] ?? "";
      const id = folder.split("_")[0];
      if (id) return id;
    }
  }
  return null;
}

/** The retired package this install was made with, if any (see WingetPackage.retired). */
export function retiredWingetPackage(
  instance: Pick<BinaryInstance, "path" | "realPath"> & { version?: string | null },
  pkg: WingetPackage,
  host: Host,
): RetiredWingetPackage | null {
  const installedId = wingetPackageId(instance, host)?.toLowerCase();
  for (const retired of pkg.retired ?? []) {
    if (installedId) {
      if (installedId === retired.id.toLowerCase()) return retired;
    } else if (retired.versions && instance.version && semver.coerce(instance.version) && semver.satisfies(semver.coerce(instance.version)!, retired.versions)) {
      return retired;
    }
  }
  return null;
}

/** The plan for a winget install: automatic only when allowlisted, per-user and installed as this package. */
export async function wingetPlan(instance: Pick<BinaryInstance, "path" | "realPath"> & { version?: string | null }, pkg: WingetPackage, host: Host): Promise<UpdatePlan> {
  const manual = `winget upgrade --id ${pkg.id} --exact --source winget`;
  const scope = wingetScope(instance, host);
  const retired = retiredWingetPackage(instance, pkg, host);
  if (retired) return retiredWingetPlan(retired, scope === "machine");
  // Installed as another package: never run an upgrade for an ID winget may not match to it.
  const installedId = wingetPackageId(instance, host);
  if (installedId && installedId.toLowerCase() !== pkg.id.toLowerCase()) {
    return {
      kind: "manual",
      command: `winget upgrade --id ${installedId} --exact --source winget`,
      reason: `Installed with winget as ${installedId}, not ${pkg.id}; let winget manage the upgrade.`,
      ...(scope === "machine" ? { needsAdmin: true } : {}),
    };
  }
  if (scope === "machine") {
    return { kind: "manual", command: manual, reason: "Installed with winget for all users (machine scope); upgrading it needs an elevated terminal.", needsAdmin: true };
  }
  if (pkg.auto && scope === "user") return { kind: "auto", command: wingetUpgradeCommand(pkg.id) };
  return {
    kind: "manual",
    command: manual,
    reason: pkg.auto ? "Installed with winget, but its install scope is unclear; let winget manage the upgrade." : "Installed with winget; let winget manage the upgrade.",
  };
}

/** HRESULTs as signed or unsigned exit codes. */
const codeOf = (hresult: number) => [hresult | 0, hresult >>> 0];
const NOT_APPLICABLE = [...codeOf(0x8a15002b), ...codeOf(0x8a15004f)]; // no applicable update / not newer
const IN_USE = codeOf(0x8a150101); // application is running
const NEEDS_ADMIN = codeOf(0x8a150019); // command requires administrator privileges

export function isWingetCommand(command: readonly string[]): boolean {
  return pathFor("win32").parse(command[0] ?? "").name.toLowerCase() === "winget";
}

/** What a non-zero winget exit code means for the user, or null (a real failure). */
export function wingetExitKind(code: number | null): "not-applicable" | "in-use" | "needs-admin" | null {
  if (code === null) return null;
  if (NOT_APPLICABLE.includes(code)) return "not-applicable";
  if (IN_USE.includes(code)) return "in-use";
  if (NEEDS_ADMIN.includes(code)) return "needs-admin";
  return null;
}

/** manifests/<first letter>/<Publisher>/<Package> in microsoft/winget-pkgs. */
export function wingetManifestPath(id: string): string | null {
  const parts = id.split(".");
  if (parts.length < 2 || !parts[0]) return null;
  return `manifests/${parts[0][0]!.toLowerCase()}/${parts.join("/")}`;
}

/** The highest version folder (folders may be "v1.0.98" or "1.4.2"; sub-packages are skipped). */
export function newestWingetVersion(names: readonly string[]): string | null {
  const versions = names.filter((n) => /^v?\d+(\.\d+)+$/i.test(n)).map((n) => n.replace(/^v/i, ""));
  return versions.sort((a, b) => semver.rcompare(semver.coerce(a)!, semver.coerce(b)!))[0] ?? null;
}

/** Newest version published in the winget repository (microsoft/winget-pkgs), or null. */
export async function fetchWingetRepoVersion(id: string): Promise<string | null> {
  const dir = wingetManifestPath(id);
  if (!dir) return null;
  const listing = await authorizedGithubGet(`https://api.github.com/repos/microsoft/winget-pkgs/contents/${dir}`);
  if (!Array.isArray(listing)) return null;
  const names = listing.filter((e): e is { type: string; name: string } => typeof e === "object" && e !== null && (e as { type?: unknown }).type === "dir").map((e) => e.name);
  return newestWingetVersion(names);
}

/**
 * winget's repository often lags behind the vendor. When the latest version
 * isn't in winget yet, don't attempt the update: say so (never a failure).
 * Unknown (lookup failed): no opinion; winget's own "no applicable update"
 * answer is handled when the update runs.
 */
export async function wingetAvailability(pkg: WingetPackage, toolName: string, latest: string, lookup: KeyedLookup): Promise<Compatibility | null> {
  const inWinget = await lookup(`winget:${pkg.id}`, () => fetchWingetRepoVersion(pkg.id));
  const a = inWinget && semver.coerce(inWinget);
  const b = semver.coerce(latest);
  if (!a || !b || semver.gte(a, b)) return null;
  const message = `${toolName} ${latest} isn't in winget yet (winget has ${inWinget}); waiting for winget.`;
  return {
    message,
    plan: { kind: "manual", command: `winget upgrade --id ${pkg.id} --exact --source winget`, reason: `${message} Run this once winget has the new version, or try again later.` },
    waiting: "winget",
  };
}