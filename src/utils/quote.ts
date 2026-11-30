/**
 * Quote one argument of a command the user copies and runs themselves, so it
 * survives Windows PowerShell 5.1 and cmd.exe (Windows) or sh/bash/zsh.
 * Plain arguments (npm flags, package specs like @scope/pkg@latest) stay bare.
 * Windows: double quotes (both shells); single quotes when the argument has a
 * character PowerShell expands inside double quotes ($, backtick, ").
 */
export function quoteArg(arg: string, platform: NodeJS.Platform): string {
  // Spaces, PowerShell's array comma and statement separators, shell metacharacters.
  if (arg !== "" && !/[\s,;&|<>()$`'"{}^!*?[\]#~]/.test(arg)) return arg;
  if (platform === "win32") return /[$`"]/.test(arg) ? `'${arg.replace(/'/g, "''")}'` : `"${arg}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** A whole command line, each argument quoted as needed. */
export function commandLine(args: readonly string[], platform: NodeJS.Platform): string {
  return args.map((arg) => quoteArg(arg, platform)).join(" ");
}
