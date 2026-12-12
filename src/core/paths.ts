/**
 * Path helpers that mirror how Claude Code lays out its config directory.
 * Pure Node — no `vscode` import, so these are unit-testable.
 */
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';

export function homeDir(): string {
  return os.homedir();
}

export function expandHome(p: string): string {
  if (p === '~') return homeDir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(), p.slice(2));
  return p;
}

/** Absolute, NFC-normalized, no trailing separator. This exact string is what we put in CLAUDE_CONFIG_DIR. */
export function normalizeDir(p: string): string {
  let r = path.resolve(expandHome(p.trim()));
  const root = path.parse(r).root;
  while (r.length > root.length && (r.endsWith('/') || r.endsWith('\\'))) r = r.slice(0, -1);
  return r.normalize('NFC');
}

export function defaultConfigDir(): string {
  return normalizeDir(path.join(homeDir(), '.claude'));
}

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const na = normalizeDir(a);
  const nb = normalizeDir(b);
  return platform === 'win32' || platform === 'darwin' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function isDefaultConfigDir(dir: string): boolean {
  return samePath(dir, defaultConfigDir());
}

/**
 * Claude Code's "global config" (~/.claude.json) lives in $HOME for the default dir,
 * and inside the config dir when CLAUDE_CONFIG_DIR is set.
 */
export function globalConfigFile(configDir: string): string {
  return isDefaultConfigDir(configDir)
    ? path.join(homeDir(), '.claude.json')
    : path.join(configDir, '.claude.json');
}

export function credentialsFile(configDir: string): string {
  return path.join(configDir, '.credentials.json');
}

export function projectsDir(configDir: string): string {
  return path.join(configDir, 'projects');
}

/**
 * True for the `projects` folder of a Claude config dir — where Claude Code keeps conversation
 * transcripts, e.g. ~/.claude/projects/C--Users-me-repo — or anything inside it. Such a folder is
 * never a valid config dir. Any `.claude/projects` counts, plus `projects` of the given `configDirs`.
 */
export function isInsideProjectsDir(dir: string, configDirs: string[] = [], platform: NodeJS.Platform = process.platform): boolean {
  const named = (p: string, name: string) => (platform === 'win32' || platform === 'darwin' ? path.basename(p).toLowerCase() : path.basename(p)) === name;
  for (let d = normalizeDir(dir); path.dirname(d) !== d; d = path.dirname(d)) {
    const parent = path.dirname(d);
    if (named(d, 'projects') && (named(parent, '.claude') || configDirs.some((c) => samePath(parent, c, platform)))) return true;
  }
  return false;
}

/** Encodes a cwd the way Claude Code names folders under projects/. */
export function encodeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

export const KEYCHAIN_BASE_SERVICE = 'Claude Code-credentials';

/**
 * macOS Keychain service name used by Claude Code:
 *  - CLAUDE_CONFIG_DIR unset  → "Claude Code-credentials"
 *  - CLAUDE_CONFIG_DIR = dir  → "Claude Code-credentials-" + sha256(dir.normalize('NFC')).slice(0, 8)
 * `envValue` must be the exact string placed in the environment.
 */
export function keychainServiceName(envValue: string | undefined): string {
  if (!envValue) return KEYCHAIN_BASE_SERVICE;
  const hash = crypto.createHash('sha256').update(envValue.normalize('NFC')).digest('hex').substring(0, 8);
  return `${KEYCHAIN_BASE_SERVICE}-${hash}`;
}

/** Candidate env strings users may have used historically for the same dir (trailing slash, ~ form). */
export function keychainServiceCandidates(configDir: string): string[] {
  if (isDefaultConfigDir(configDir)) return [KEYCHAIN_BASE_SERVICE];
  const dir = normalizeDir(configDir);
  const variants = new Set<string>([dir, dir + path.sep]);
  const home = homeDir();
  if (dir.startsWith(home + path.sep)) {
    const rest = dir.slice(home.length + 1);
    variants.add('~/' + rest.split(path.sep).join('/'));
    variants.add(path.join(home, rest));
  }
  return [...variants].map((v) => keychainServiceName(v));
}

/** Value to put in CLAUDE_CONFIG_DIR for a profile (undefined = leave unset → default dir). */
export function envValueForConfigDir(configDir: string): string | undefined {
  return isDefaultConfigDir(configDir) ? undefined : normalizeDir(configDir);
}

export function slugify(label: string): string {
  const ascii = label
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
  return ascii || 'account-' + crypto.randomBytes(3).toString('hex');
}
