/**
 * Optional status-line bridge.
 * Claude Code pipes a JSON snapshot (incl. `rate_limits`, `session_id`, `cwd`) to the configured
 * status-line command on every refresh. The bridge saves that JSON to
 * $CLAUDE_CONFIG_DIR/.account-switcher/statusline.json, then runs the user's original status-line
 * command (kept base64-encoded as an argument) so their status line keeps working unchanged.
 * This gives live usage per account without the extension spending any API calls or tokens.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { readJsonOrUndefined, statOrUndefined, writeFileAtomic } from './fsx';
import { normalizeStatuslineUsage, NormalizedUsage } from './usage';

export const BRIDGE_MARKER = 'claude-account-switcher-statusline';
export const CACHE_DIR = '.account-switcher';

export const SH_SCRIPT = `#!/bin/sh
# ${BRIDGE_MARKER} v1 — written by the Claude Account Switcher VS Code extension.
d="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/${CACHE_DIR}"
mkdir -p "$d" 2>/dev/null
t="$d/statusline.json.$$"
cat > "$t"
mv -f "$t" "$d/statusline.json" 2>/dev/null || { cp "$t" "$d/statusline.json"; rm -f "$t"; }
if [ -n "$1" ]; then
  o=$(printf '%s' "$1" | base64 -d 2>/dev/null || printf '%s' "$1" | base64 -D 2>/dev/null)
  if [ -n "$o" ]; then
    sh -c "$o" < "$d/statusline.json"
    exit $?
  fi
fi
j=$(cat "$d/statusline.json")
f=$(printf '%s' "$j" | sed -n 's/.*"five_hour":{[^}]*"used_percentage":\\([0-9.]*\\).*/\\1/p')
s=$(printf '%s' "$j" | sed -n 's/.*"seven_day":{[^}]*"used_percentage":\\([0-9.]*\\).*/\\1/p')
out=""
[ -n "$f" ] && out="5h $(printf '%.0f' "$f")%"
[ -n "$s" ] && out="\${out:+$out · }7d $(printf '%.0f' "$s")%"
printf '%s' "$out"
exit 0
`;

export const PS_SCRIPT = `# ${BRIDGE_MARKER} v1 — written by the Claude Account Switcher VS Code extension.
param([string]$orig = '')
$ErrorActionPreference = 'SilentlyContinue'
$base = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
$d = Join-Path $base '${CACHE_DIR}'
New-Item -ItemType Directory -Force -Path $d | Out-Null
$json = [Console]::In.ReadToEnd()
$f = Join-Path $d 'statusline.json'
[IO.File]::WriteAllText("$f.tmp", $json)
Move-Item -Force "$f.tmp" $f
if ($orig) {
  $cmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($orig))
  if (Get-Command bash -ErrorAction SilentlyContinue) { $json | bash -c $cmd } else { $json | cmd /c $cmd }
  exit $LASTEXITCODE
}
try {
  $o = $json | ConvertFrom-Json
  $p = @()
  if ($o.rate_limits.five_hour) { $p += ('5h {0:N0}%' -f [double]$o.rate_limits.five_hour.used_percentage) }
  if ($o.rate_limits.seven_day) { $p += ('7d {0:N0}%' -f [double]$o.rate_limits.seven_day.used_percentage) }
  [Console]::Out.Write(($p -join ' · '))
} catch {}
`;

export function scriptFileName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'statusline-bridge.ps1' : 'statusline-bridge.sh';
}

export async function writeBridgeScript(storageDir: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const file = path.join(storageDir, scriptFileName(platform));
  await writeFileAtomic(file, platform === 'win32' ? PS_SCRIPT : SH_SCRIPT, 0o755);
  return file;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildBridgeCommand(scriptFile: string, originalCommand: string | undefined, platform: NodeJS.Platform = process.platform): string {
  const b64 = originalCommand ? Buffer.from(originalCommand, 'utf8').toString('base64') : '';
  if (platform === 'win32') {
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptFile}"${b64 ? ' ' + b64 : ''}`;
  }
  return `sh ${shQuote(scriptFile)}${b64 ? ' ' + b64 : ''}`;
}

export function isBridgeCommand(cmd: unknown): boolean {
  return typeof cmd === 'string' && /statusline-bridge\.(sh|ps1)/.test(cmd);
}

/** Recover the user's original command from a bridge command line. */
export function originalFromBridgeCommand(cmd: string): string | undefined {
  const m = /statusline-bridge\.(?:sh|ps1)['"]?\s+([A-Za-z0-9+/=]+)\s*$/.exec(cmd);
  if (!m) return undefined;
  try {
    return Buffer.from(m[1], 'base64').toString('utf8') || undefined;
  } catch {
    return undefined;
  }
}

export function settingsFile(configDir: string): string {
  return path.join(configDir, 'settings.json');
}

async function readSettings(file: string): Promise<any> {
  try {
    const text = await fsp.readFile(file, 'utf8');
    return text.trim() ? JSON.parse(text) : {};
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {};
    throw new Error(`${file} 不是有效的 JSON，未做任何修改：${err?.message ?? err}`);
  }
}

/** Write through symlinks (shared settings.json) rather than replacing the link with a file. */
async function writeSettings(file: string, json: any): Promise<void> {
  let target = file;
  try {
    target = await fsp.realpath(file);
  } catch {
    /* new file */
  }
  await writeFileAtomic(target, JSON.stringify(json, null, 2) + '\n');
}

export async function bridgeInstalledIn(configDir: string): Promise<boolean> {
  const s = await readSettings(settingsFile(configDir)).catch(() => ({}));
  return isBridgeCommand(s?.statusLine?.command);
}

export async function installBridge(configDir: string, scriptFile: string, platform: NodeJS.Platform = process.platform): Promise<'installed' | 'already'> {
  const file = settingsFile(configDir);
  const s = await readSettings(file);
  const current = s.statusLine;
  if (isBridgeCommand(current?.command)) {
    const original = originalFromBridgeCommand(current.command);
    const want = buildBridgeCommand(scriptFile, original, platform);
    if (want === current.command) return 'already';
    s.statusLine = { ...current, command: want };
  } else {
    const original = current?.type === 'command' && typeof current.command === 'string' ? current.command : undefined;
    s.statusLine = { ...(current ?? {}), type: 'command', command: buildBridgeCommand(scriptFile, original, platform) };
  }
  await writeSettings(file, s);
  return 'installed';
}

export async function uninstallBridge(configDir: string): Promise<boolean> {
  const file = settingsFile(configDir);
  const s = await readSettings(file);
  const cmd = s?.statusLine?.command;
  if (!isBridgeCommand(cmd)) return false;
  const original = originalFromBridgeCommand(cmd);
  if (original) s.statusLine = { ...s.statusLine, command: original };
  else delete s.statusLine;
  await writeSettings(file, s);
  return true;
}

export interface StatuslineSnapshot {
  capturedAt: number;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  model?: string;
  costUsd?: number;
  contextUsedPct?: number;
  usage?: NormalizedUsage;
}

export function statuslineCacheFile(configDir: string): string {
  return path.join(configDir, CACHE_DIR, 'statusline.json');
}

export async function readStatuslineSnapshot(configDir: string): Promise<StatuslineSnapshot | undefined> {
  const file = statuslineCacheFile(configDir);
  const st = await statOrUndefined(file);
  if (!st) return undefined;
  const j = await readJsonOrUndefined(file);
  if (!j) return undefined;
  const capturedAt = st.mtimeMs;
  const cw = j.context_window;
  return {
    capturedAt,
    sessionId: typeof j.session_id === 'string' ? j.session_id : undefined,
    transcriptPath: typeof j.transcript_path === 'string' ? j.transcript_path : undefined,
    cwd: j.workspace?.current_dir ?? j.cwd,
    model: j.model?.display_name ?? j.model?.id,
    costUsd: typeof j.cost?.total_cost_usd === 'number' ? j.cost.total_cost_usd : undefined,
    contextUsedPct: typeof cw?.used_percentage === 'number' ? cw.used_percentage : typeof cw?.remaining_percentage === 'number' ? 100 - cw.remaining_percentage : undefined,
    usage: normalizeStatuslineUsage(j, capturedAt),
  };
}
