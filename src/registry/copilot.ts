import type { BinaryInstance } from "../types";
import { exec, type ExecResult } from "../utils/exec";
import { getHost } from "../utils/host";
import { readPackageVersionNear } from "../utils/npm";
import { normalizePath } from "../utils/paths";
import { extractVersion } from "../utils/version";
import { createNpmPackageTool } from "./npm-package-tool";
import { brewPlan } from "./shared";
import { githubRelease } from "../whatsnew/sources";

// docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli
// and the CLI command reference (`copilot update`). npm and GitHub releases share
// one version line. The CLI also auto-updates itself by default.

const PKG = "@github/copilot";

/** VS Code's own install folders (user and system installs, Insiders), as the folder that holds `bin`. */
const VSCODE_INSTALL_DIRS = new Set(["microsoft vs code", "microsoft vs code insiders"]);

/**
 * Launchers that VS Code puts on PATH as `copilot`. They forward to the real
 * CLI elsewhere on PATH and otherwise *prompt to install it*, so they are not
 * an install: never version-check or update through them.
 * - the Copilot Chat extension's launcher in its storage (also Insiders, VSCodium, Cursor):
 *   .../globalStorage/github.copilot-chat/copilotCli/copilot.bat
 * - VS Code's own shim: <VS Code>/bin/copilot-shim/copilot.exe (and a `copilot` script),
 *   e.g. %LOCALAPPDATA%\Programs\Microsoft VS Code\bin\copilot-shim\copilot.exe
 * - a `copilot` launcher directly in a VS Code install's bin folder.
 */
function isVsCodeLauncherPath(p: string): boolean {
  const dirs = normalizePath(p, getHost().platform).toLowerCase().split("/").slice(0, -1);
  if (dirs.includes("github.copilot-chat") || dirs.includes("copilot-shim")) return true;
  return dirs.at(-1) === "bin" && VSCODE_INSTALL_DIRS.has(dirs.at(-2) ?? "");
}

/** By path alone: false for VS Code's launchers, true for anything else. */
export function isCopilotCli(instance: Pick<BinaryInstance, "path" | "realPath">): boolean {
  return !isVsCodeLauncherPath(instance.path) && !isVsCodeLauncherPath(instance.realPath);
}

/**
 * Output of a launcher that offers to install the CLI instead of being it:
 * "Installation instructions: https://docs.github.com/.../install-copilot-cli"
 * and "Install GitHub Copilot CLI? [y/N]".
 */
export function isInstallPrompt(output: string): boolean {
  return /\binstall (?:github )?copilot cli\?/i.test(output) || /installation instructions:.*install-copilot-cli/i.test(output);
}

/**
 * `--version` results from identify(), handed to the getInstalledVersion() call
 * of the same scan so the binary runs once. Taken (deleted) on first use, so a
 * re-check after an update or a rescan always runs it again.
 */
const handoff = new Map<string, ExecResult>();

/**
 * Is this copy the Copilot CLI? VS Code launchers by path; an npm package next
 * to it is enough; anything else runs `--version` once (no stdin, with a
 * timeout: a prompting launcher can't hang the scan) and a copy that asks to
 * install Copilot CLI is not installed.
 */
async function identifyCopilot(instance: Pick<BinaryInstance, "path" | "realPath">): Promise<boolean> {
  if (!isCopilotCli(instance)) return false;
  if (await readPackageVersionNear(instance.path, instance.realPath, PKG)) return true;
  const res = await exec(instance.path, ["--version"]);
  if (isInstallPrompt(`${res.stdout}\n${res.stderr}`)) return false;
  handoff.set(instance.path, res);
  return true;
}

const tool = createNpmPackageTool({
  id: "copilot",
  group: "agents",
  name: "GitHub Copilot CLI",
  shortName: "Copilot",
  description: "GitHub Copilot's coding agent for the terminal",
  docsUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
  releaseNotes: githubRelease("github/copilot-cli"),
  binNames: ["copilot"],
  pkg: PKG,
  // The install script uses ~/.local/bin, or /usr/local/bin when run as root.
  refineInstallMethod: (method) => (method === "unknown" ? "native" : method),
  otherPlan: (instance) => {
    switch (instance.installMethod) {
      case "native":
        return { kind: "auto", command: [instance.path, "update"] };
      case "brew":
        return brewPlan("copilot-cli", true);
      default:
        return null;
    }
  },
});

// winget: not on the allowlist. A real upgrade (v1.0.97 -> v1.0.98, per-user, winget 1.11)
// failed with 0x8A150014 "No installed package found": winget can't match its own install.
export const copilot = {
  ...tool,
  identify: identifyCopilot,
  async getInstalledVersion(instance: BinaryInstance) {
    const res = handoff.get(instance.path);
    if (!res) return tool.getInstalledVersion(instance);
    handoff.delete(instance.path);
    // identify() found no package.json, so this is what versionFromCommand would return.
    return res.ok ? (extractVersion(res.stdout) ?? extractVersion(res.stderr)) : null;
  },
  winget: { id: "GitHub.Copilot", auto: false },
};
