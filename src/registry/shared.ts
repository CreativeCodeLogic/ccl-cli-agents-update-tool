import type { BinaryInstance, UpdatePlan } from "../types";
import { exec } from "../utils/exec";
import { getHost, type Host } from "../utils/host";
import { isVoltaPath } from "../utils/installMethod";
import { getNpmGlobalPaths, isInCurrentNpmGlobal, npmPrefixOf } from "../utils/npm";
import { allowScriptsFlag, getNpmScriptPolicy, NPM_SCRIPT_NEEDED, npmScriptArgs } from "../utils/npm-scripts";
import { commandLine } from "../utils/quote";
import { extractVersion } from "../utils/version";

/** Run `<bin> <args>` and extract a version from its output; null on any failure. */
export async function versionFromCommand(
  bin: string,
  args: string[] = ["--version"],
  timeoutMs?: number,
): Promise<string | null> {
  const res = await exec(bin, args, timeoutMs);
  if (!res.ok) return null;
  return extractVersion(res.stdout) ?? extractVersion(res.stderr);
}

/**
 * Plan for an npm-installed copy: auto only when `npm install -g` (with the
 * npm on PATH) replaces this exact copy. Returns null for non-npm installs.
 */
export async function npmGlobalPlan(instance: BinaryInstance, pkg: string): Promise<UpdatePlan | null> {
  if (instance.installMethod !== "npm") return null;
  if (await isInCurrentNpmGlobal(instance.path, instance.realPath)) return npmInstallPlan(pkg, "latest");
  if (isVoltaPath(instance.path, getHost())) {
    return { kind: "manual", command: `volta install ${pkg}`, reason: "Managed by Volta; let Volta install the new version." };
  }
  const plan = await otherPrefixPlan(instance, pkg, "latest");
  if (plan) return plan;
  // That npm's version is unknown here: the flag would only be a warning before npm 11.16.
  const scripts = NPM_SCRIPT_NEEDED[pkg] ? ` On npm 12 or later add --allow-scripts=${pkg} (its install script ${NPM_SCRIPT_NEEDED[pkg]}).` : "";
  return {
    kind: "manual",
    command: `npm install -g ${pkg}@latest`,
    reason: `Installed under a different Node.js/npm prefix (version manager?); run this with that Node version active.${scripts}`,
  };
}

/**
 * A copy in another global npm folder than the one the npm on PATH installs to
 * (e.g. %APPDATA%\npm while fnm's Node is active): a manual
 * `npm install -g <pkg>@<spec> --prefix "<that folder>"`, which updates it where
 * it is. A plain `npm install -g` would add a second copy to the active folder
 * and leave this one behind. Never automatic: it writes into a folder the
 * active Node.js doesn't own. The active npm runs it, so its install-script
 * policy applies (npm 12 --allow-scripts). Null when the folder isn't known.
 */
export async function otherPrefixPlan(instance: BinaryInstance, pkg: string, spec: string, host: Host = getHost()): Promise<UpdatePlan | null> {
  const copy = npmPrefixOf(instance.path, instance.realPath, pkg, host);
  if (!copy) return null;
  const active = (await getNpmGlobalPaths())?.prefix ?? null;
  const policy = await getNpmScriptPolicy();
  const scripts = npmScriptArgs(pkg, spec, policy);
  const flags = scripts.kind === "denied" ? ["--ignore-scripts=false", allowScriptsFlag([pkg], policy)] : scripts.args;
  const where = active ? `your active npm installs to ${active}` : "that isn't where the npm on PATH installs";
  const denied = scripts.kind === "denied" ? ` Your npm config turns install scripts off (ignore-scripts=true), and ${pkg} needs its install script (it ${NPM_SCRIPT_NEEDED[pkg]}); this allows it once.` : "";
  return {
    kind: "manual",
    command: commandLine(["npm", "install", "-g", ...flags, `${pkg}@${spec}`, "--prefix", copy.prefix], host.platform),
    reason: `Installed in ${copy.prefix}, but ${where}. This updates that copy in its own folder (a plain npm install -g would add a second copy instead).${denied}`,
    needsAdmin: !host.fs.isWritable(copy.root),
  };
}

/**
 * `npm install -g <pkg>@<spec>` with the npm on PATH, as an automatic plan: with
 * --allow-scripts when npm would block the package's own install script, or a
 * manual plan when the user turned install scripts off (never overridden).
 */
export async function npmInstallPlan(pkg: string, spec: string): Promise<UpdatePlan> {
  const scripts = npmScriptArgs(pkg, spec, await getNpmScriptPolicy());
  if (scripts.kind === "denied") return { kind: "manual", command: scripts.command, reason: scripts.reason };
  return { kind: "auto", command: ["npm", "install", "-g", ...scripts.args, `${pkg}@${spec}`] };
}

export const brewPlan = (token: string, cask = false): UpdatePlan => ({
  kind: "manual",
  command: `brew upgrade ${cask ? "--cask " : ""}${token}`,
  reason: "Installed with Homebrew; let brew manage the upgrade.",
});
