import { afterEach, describe, expect, it } from "vitest";
import { claude } from "../src/registry/claude";
import { codex } from "../src/registry/codex";
import { firebase } from "../src/registry/firebase";
import { computeNeedsAdmin } from "../src/scan";
import { selfUpdatePlan } from "../src/selfupdate";
import { setHost, type Host } from "../src/utils/host";
import { npmPrefixOf, primeNpmGlobalPaths } from "../src/utils/npm";
import { primeNpmScriptPolicy } from "../src/utils/npm-scripts";
import { commandLine, quoteArg } from "../src/utils/quote";
import { fakeHost, instance, win } from "./helpers";

// A copy in another global npm folder than the active npm's: the plan must update
// it where it is (--prefix), never `npm install -g` into the active folder, which
// is how a second, shadowed copy appears.

let restore = () => {};
afterEach(() => {
  restore();
  primeNpmGlobalPaths(null);
});
function use(host: Host, activePrefix: string, activeRoot: string): Host {
  restore();
  restore = setHost(host);
  primeNpmGlobalPaths({ prefix: activePrefix, root: activeRoot });
  return host;
}
const npm12 = (allowScripts: string[] = [], ignoreScripts = false) =>
  primeNpmScriptPolicy({ version: "12.2.1", allowScripts, ignoreScripts, allowAll: false });

// Windows, fnm active (the reported machine): Codex and Firebase in %APPDATA%\npm.
const home = "C:/Users/Jane Doe";
const appDataNpm = win(`${home}/AppData/Roaming/npm`);
const fnmShell = win(`${home}/AppData/Local/fnm_multishells/19204_1764460000000`);

function fnmWindows(packages: string[], writable = [win(home)]): Host {
  return use(
    fakeHost({
      platform: "win32",
      homedir: win(home),
      files: packages.map((pkg) => win(`${home}/AppData/Roaming/npm/node_modules/${pkg}/package.json`)),
      writable,
    }),
    fnmShell,
    `${fnmShell}\\node_modules`,
  );
}

describe("Windows: fnm active, copies in %APPDATA%\\npm", () => {
  it("Codex: npm install -g into that copy's folder, quoted (space in the user name)", async () => {
    fnmWindows(["@openai/codex"]);
    const plan = await codex.getUpdatePlan(instance(`${appDataNpm}\\codex.cmd`, "npm"));
    expect(plan).toEqual({
      kind: "manual",
      command: `npm install -g @openai/codex@latest --prefix "${appDataNpm}"`,
      reason: `Installed in ${appDataNpm}, but your active npm installs to ${fnmShell}. This updates that copy in its own folder (a plain npm install -g would add a second copy instead).`,
      needsAdmin: false,
    });
  });

  it("Firebase: same, never automatic", async () => {
    fnmWindows(["firebase-tools"]);
    const plan = await firebase.getUpdatePlan(instance(`${appDataNpm}\\firebase.cmd`, "npm"));
    expect(plan).toMatchObject({ kind: "manual", command: `npm install -g firebase-tools@latest --prefix "${appDataNpm}"` });
  });

  it("npm 12: adds --allow-scripts for a package whose install script must run", async () => {
    fnmWindows(["@anthropic-ai/claude-code"]);
    npm12();
    const plan = await claude.getUpdatePlan(instance(`${appDataNpm}\\claude.cmd`, "npm"));
    expect(plan).toMatchObject({
      kind: "manual",
      command: `npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@latest --prefix "${appDataNpm}"`,
    });
  });

  it("npm 12 with the user's own allow list: the comma list is quoted for PowerShell", async () => {
    fnmWindows(["@anthropic-ai/claude-code"]);
    npm12(["esbuild"]);
    const plan = await claude.getUpdatePlan(instance(`${appDataNpm}\\claude.cmd`, "npm"));
    expect(plan).toMatchObject({
      command: `npm install -g "--allow-scripts=esbuild,@anthropic-ai/claude-code" @anthropic-ai/claude-code@latest --prefix "${appDataNpm}"`,
    });
  });

  it("ignore-scripts=true: allows the script once, and says so", async () => {
    fnmWindows(["@anthropic-ai/claude-code"]);
    npm12([], true);
    const plan = await claude.getUpdatePlan(instance(`${appDataNpm}\\claude.cmd`, "npm"));
    expect(plan).toMatchObject({
      command: `npm install -g --ignore-scripts=false --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@latest --prefix "${appDataNpm}"`,
    });
    expect(plan.kind === "manual" && plan.reason).toContain("ignore-scripts=true");
  });

  it("needs admin when that folder isn't writable (and not the active one's verdict)", async () => {
    const host = fnmWindows(["@openai/codex"], [fnmShell]);
    const i = instance(`${appDataNpm}\\codex.cmd`, "npm");
    const plan = await codex.getUpdatePlan(i);
    expect(plan).toMatchObject({ needsAdmin: true });
    expect(computeNeedsAdmin(codex, i, plan, host, `${fnmShell}\\node_modules`)).toBe(true);
    expect(computeNeedsAdmin(codex, i, plan, { ...host, elevated: true }, `${fnmShell}\\node_modules`)).toBe(false);
  });
});

describe("Windows: nvm-windows", () => {
  it("a copy under another Node version's folder (active: C:\\nvm4w\\nodejs)", async () => {
    const other = win(`${home}/AppData/Roaming/nvm/v20.19.0`);
    use(
      fakeHost({ platform: "win32", homedir: win(home), files: [win(`${home}/AppData/Roaming/nvm/v20.19.0/node_modules/@openai/codex/package.json`)] }),
      win("C:/nvm4w/nodejs"),
      win("C:/nvm4w/nodejs/node_modules"),
    );
    const plan = await codex.getUpdatePlan(instance(`${other}\\codex.cmd`, "npm"));
    expect(plan).toMatchObject({
      kind: "manual",
      command: `npm install -g @openai/codex@latest --prefix "${other}"`,
      reason: expect.stringContaining(`Installed in ${other}, but your active npm installs to ${win("C:/nvm4w/nodejs")}.`),
    });
  });

  it("a folder PowerShell would expand inside double quotes ($): single quotes", async () => {
    const odd = win("C:/Users/$admin/npm");
    use(fakeHost({ platform: "win32", homedir: win(home), files: [win("C:/Users/$admin/npm/node_modules/@openai/codex/package.json")] }), appDataNpm, `${appDataNpm}\\node_modules`);
    const plan = await codex.getUpdatePlan(instance(`${odd}\\codex.cmd`, "npm"));
    expect(plan).toMatchObject({ command: `npm install -g @openai/codex@latest --prefix '${odd}'` });
  });

  it("an npm shim whose folder has no such package: the old advice (can't tell the folder)", async () => {
    use(fakeHost({ platform: "win32", homedir: win(home) }), fnmShell, `${fnmShell}\\node_modules`);
    const plan = await codex.getUpdatePlan(instance(win("C:/Tools/codex.cmd"), "npm"));
    expect(plan).toMatchObject({ kind: "manual", command: "npm install -g @openai/codex@latest" });
  });
});

describe("macOS and Linux: nvm and fnm", () => {
  it("nvm: the copy's own prefix, not the active one", async () => {
    use(fakeHost({ platform: "linux", homedir: "/home/jane" }), "/home/jane/.nvm/versions/node/v24.11.0", "/home/jane/.nvm/versions/node/v24.11.0/lib/node_modules");
    const nvm20 = "/home/jane/.nvm/versions/node/v20.19.0";
    const plan = await codex.getUpdatePlan(instance(`${nvm20}/bin/codex`, "npm", `${nvm20}/lib/node_modules/@openai/codex/bin/codex.js`));
    expect(plan).toMatchObject({
      kind: "manual",
      command: `npm install -g @openai/codex@latest --prefix ${nvm20}`,
      reason: `Installed in ${nvm20}, but your active npm installs to /home/jane/.nvm/versions/node/v24.11.0. This updates that copy in its own folder (a plain npm install -g would add a second copy instead).`,
    });
  });

  it("fnm (macOS), a folder with a space: single-quoted", async () => {
    const shell = "/Users/jane/.local/state/fnm_multishells/41_1764460000000";
    use(fakeHost({ platform: "darwin", homedir: "/Users/jane" }), shell, `${shell}/lib/node_modules`);
    const prefix = "/Users/jane/Library/Application Support/fnm/node-versions/v22.21.0/installation";
    const plan = await firebase.getUpdatePlan(instance(`${prefix}/bin/firebase`, "npm", `${prefix}/lib/node_modules/firebase-tools/lib/bin/firebase.js`));
    expect(plan).toMatchObject({ command: `npm install -g firebase-tools@latest --prefix '${prefix}'` });
  });

  it("CCL CAUT itself in another prefix: the exact version, into that prefix", async () => {
    use(fakeHost({ platform: "win32", homedir: win(home) }), fnmShell, `${fnmShell}\\node_modules`);
    const plan = await selfUpdatePlan(
      { path: `${appDataNpm}\\ccl-caut.cmd`, realPath: `${appDataNpm}\\node_modules\\ccl-caut\\dist\\index.js`, installMethod: "npm" },
      "1.3.1",
    );
    expect(plan).toMatchObject({ kind: "manual", command: `npm install -g ccl-caut@1.3.1 --prefix "${appDataNpm}"` });
  });
});

describe("npmPrefixOf", () => {
  const linux = fakeHost({ platform: "linux", homedir: "/home/jane" });
  it("finds the prefix of scoped and unscoped packages, also from nested files", () => {
    expect(npmPrefixOf("/x/bin/codex", "/x/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/codex", "@openai/codex", linux)).toEqual({
      prefix: "/x",
      root: "/x/lib/node_modules",
    });
    expect(npmPrefixOf("/x/bin/firebase", "/x/lib/node_modules/firebase-tools/lib/bin/firebase.js", "firebase-tools", linux)).toEqual({ prefix: "/x", root: "/x/lib/node_modules" });
  });
  it("is null for anything that isn't a global npm layout", () => {
    expect(npmPrefixOf("/home/jane/proj/node_modules/.bin/codex", "/home/jane/proj/node_modules/@openai/codex/bin/codex.js", "@openai/codex", linux)).toBeNull();
    expect(npmPrefixOf("/usr/bin/codex", "/usr/bin/codex", "@openai/codex", linux)).toBeNull();
    expect(npmPrefixOf("/x/bin/codex", "/x/lib/node_modules/codex/bin/codex.js", "@openai/codex", linux)).toBeNull();
  });
});

describe("quoting copied commands", () => {
  it("leaves plain arguments bare", () => {
    expect(commandLine(["npm", "install", "-g", "--allow-scripts=@anthropic-ai/claude-code", "@openai/codex@latest", "--prefix", "C:\\nvm4w\\nodejs"], "win32")).toBe(
      "npm install -g --allow-scripts=@anthropic-ai/claude-code @openai/codex@latest --prefix C:\\nvm4w\\nodejs",
    );
  });
  it("Windows: double quotes, single quotes when PowerShell would expand", () => {
    expect(quoteArg("C:\\Users\\Jane Doe\\AppData\\Roaming\\npm", "win32")).toBe('"C:\\Users\\Jane Doe\\AppData\\Roaming\\npm"');
    expect(quoteArg("a,b", "win32")).toBe('"a,b"');
    expect(quoteArg("C:\\Users\\$x", "win32")).toBe("'C:\\Users\\$x'");
    expect(quoteArg("C:\\it's $x", "win32")).toBe("'C:\\it''s $x'");
  });
  it("POSIX: single quotes", () => {
    expect(quoteArg("/Users/jane/Application Support", "darwin")).toBe("'/Users/jane/Application Support'");
    expect(quoteArg("/it's", "linux")).toBe("'/it'\\''s'");
  });
});
