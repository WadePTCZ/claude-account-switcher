/**
 * Builds the command line that launches `claude` for a given account, for whichever shell the
 * integrated terminal runs. The env var is set inline so it wins over anything inherited.
 */
export type ShellKind = 'posix' | 'fish' | 'pwsh' | 'cmd';

export function detectShellKind(shellPath: string | undefined, platform: NodeJS.Platform = process.platform): ShellKind {
  const s = (shellPath ?? '').toLowerCase().replace(/\\/g, '/');
  const base = s.split('/').pop() ?? '';
  if (base.startsWith('fish')) return 'fish';
  if (base.startsWith('pwsh') || base.startsWith('powershell')) return 'pwsh';
  if (base === 'cmd.exe' || base === 'cmd') return 'cmd';
  if (base) return 'posix'; // bash, zsh, sh, git-bash, wsl…
  return platform === 'win32' ? 'pwsh' : 'posix';
}

export function quoteArg(kind: ShellKind, s: string): string {
  switch (kind) {
    case 'posix':
      return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
    case 'fish':
      return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    case 'pwsh':
      return /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`;
    case 'cmd':
      return /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
  }
}

/** An executable path as the first word of a command line; PowerShell runs a quoted path only after `&`. */
export function quoteExecutable(kind: ShellKind, exe: string): string {
  const q = quoteArg(kind, exe);
  return kind === 'pwsh' && q !== exe ? `& ${q}` : q;
}

/**
 * @param envValue exact CLAUDE_CONFIG_DIR value, or undefined to make sure it is unset (default ~/.claude)
 */
export function buildClaudeCommand(kind: ShellKind, claudeCmd: string, args: string[], envValue: string | undefined): string {
  const argStr = args.map((a) => quoteArg(kind, a)).join(' ');
  const tail = argStr ? `${claudeCmd} ${argStr}` : claudeCmd;
  switch (kind) {
    case 'posix':
    case 'fish':
      return envValue ? `env CLAUDE_CONFIG_DIR=${quoteArg(kind, envValue)} ${tail}` : `env -u CLAUDE_CONFIG_DIR ${tail}`;
    case 'pwsh':
      // Always quote: an unquoted path on the right of an assignment would be run as a command.
      return envValue
        ? `$env:CLAUDE_CONFIG_DIR='${envValue.replace(/'/g, "''")}'; ${tail}`
        : `Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue; ${tail}`;
    case 'cmd':
      return envValue ? `set "CLAUDE_CONFIG_DIR=${envValue}" && ${tail}` : `set "CLAUDE_CONFIG_DIR=" && ${tail}`;
  }
}
