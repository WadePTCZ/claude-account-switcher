/**
 * Finding the `claude` executable for the terminals this extension opens. The setting defaults to the bare
 * command `claude`, which fails ("'claude' 不是內部或外部命令") when it is not on PATH — e.g. the native
 * installer's ~/.local/bin was never added to PATH, or only the official VS Code extension (which bundles
 * its own binary) is installed. Pure Node — no `vscode` import, so it is unit-testable.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';

/**
 * Claude Code 2.1.339+ records the account / organization that owns each session and stops before the
 * conversation continues on another one ("This session belongs to another account"; VS Code panel: "This
 * session can't continue on your current sign-in"). Set to 1, the same session continues on the current sign-in.
 */
export const ACCOUNT_DIALOG_ENV = 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG';

export interface FindClaudeOptions {
  home: string;
  /** Install folders of the official Claude Code VS Code extension; it ships resources/native-binary/claude. */
  bundledDirs?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isFile?: (p: string) => Promise<boolean>;
}

/**
 * Absolute path of an installed `claude` to run instead of the bare command. Undefined when `claude` is on
 * PATH (keep running it as configured) or nothing is installed in the known places.
 * Async on purpose: PATH can hold network folders, and a synchronous stat on one can freeze the extension host.
 */
export async function findClaudeExecutable(opts: FindClaudeOptions): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const isFile = opts.isFile ?? fileExists;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const exts = platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .filter(Boolean)
    .map((d) => d.replace(/^"(.*)"$/, '$1'));
  const onPath = await Promise.all(dirs.flatMap((d) => exts.map((e) => isFile(p.join(d, 'claude' + e)))));
  if (onPath.some(Boolean)) return undefined;
  const exe = platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [p.join(opts.home, '.local', 'bin', exe), ...(opts.bundledDirs ?? []).map((d) => p.join(d, 'resources', 'native-binary', exe))];
  for (const c of candidates) if (await isFile(c)) return c;
  return undefined;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isFile();
  } catch {
    return false;
  }
}
