/**
 * Share user-level Claude Code config (settings, CLAUDE.md, agents, commands, skills…) from the
 * default ~/.claude into an isolated profile dir via symlinks (junctions for folders on Windows),
 * so every account sees the same personal setup while keeping its own login and history.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { samePath } from './paths';

export const DEFAULT_SHARED_ITEMS = ['settings.json', 'CLAUDE.md', 'agents', 'commands', 'skills', 'output-styles', 'plugins', 'keybindings.json'];

export interface LinkReport {
  linked: string[];
  copied: string[];
  skipped: { item: string; reason: string }[];
}

export async function linkSharedItems(sourceDir: string, targetDir: string, items: string[], platform: NodeJS.Platform = process.platform): Promise<LinkReport> {
  const report: LinkReport = { linked: [], copied: [], skipped: [] };
  if (samePath(sourceDir, targetDir)) return report;
  await fsp.mkdir(targetDir, { recursive: true });
  for (const item of items) {
    if (!item || item.includes('..') || path.isAbsolute(item)) {
      report.skipped.push({ item, reason: '不合法的項目名稱' });
      continue;
    }
    const src = path.join(sourceDir, item);
    const dst = path.join(targetDir, item);
    let srcStat;
    try {
      srcStat = await fsp.stat(src);
    } catch {
      report.skipped.push({ item, reason: '來源不存在' });
      continue;
    }
    try {
      const l = await fsp.lstat(dst);
      if (l.isSymbolicLink()) {
        const to = await fsp.readlink(dst);
        report.skipped.push({ item, reason: samePath(path.resolve(path.dirname(dst), to), src) ? '已連結' : '目標已是其他連結' });
      } else {
        report.skipped.push({ item, reason: '目標已存在（不覆寫）' });
      }
      continue;
    } catch {
      /* dst missing → create */
    }
    try {
      if (srcStat.isDirectory()) {
        await fsp.symlink(src, dst, platform === 'win32' ? 'junction' : 'dir');
      } else {
        await fsp.symlink(src, dst, 'file');
      }
      report.linked.push(item);
    } catch (err: any) {
      // Windows file symlinks need Developer Mode/admin; fall back to a one-time copy.
      if (srcStat.isFile()) {
        await fsp.copyFile(src, dst);
        report.copied.push(item);
      } else {
        report.skipped.push({ item, reason: err?.message ?? String(err) });
      }
    }
  }
  return report;
}
