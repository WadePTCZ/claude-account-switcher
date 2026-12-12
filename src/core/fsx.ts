import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function statOrUndefined(p: string): Promise<fs.Stats | undefined> {
  try {
    return await fsp.stat(p);
  } catch {
    return undefined;
  }
}

export async function readTextOrUndefined(p: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

export async function readJsonOrUndefined<T = any>(p: string): Promise<T | undefined> {
  const text = await readTextOrUndefined(p);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Write via temp file + rename so readers never see a half-written file. */
export async function writeFileAtomic(file: string, data: string | Buffer, mode?: number): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, data, mode !== undefined ? { mode } : undefined);
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    // Windows can refuse rename over a file held open by another process; fall back to direct write.
    await fsp.writeFile(file, data, mode !== undefined ? { mode } : undefined);
    await fsp.rm(tmp, { force: true });
    if (!(await exists(file))) throw err;
  }
  if (mode !== undefined && process.platform !== 'win32') {
    await fsp.chmod(file, mode).catch(() => undefined);
  }
}

export async function writeJsonAtomic(file: string, value: unknown, mode?: number): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', mode);
}

/** Recursive copy that preserves mtimes (so "newest wins" logic keeps working after a copy). */
export async function copyRecursive(src: string, dst: string): Promise<number> {
  const st = await statOrUndefined(src);
  if (!st) return 0;
  if (st.isDirectory()) {
    await fsp.mkdir(dst, { recursive: true });
    let n = 0;
    for (const entry of await fsp.readdir(src)) {
      n += await copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
    return n;
  }
  if (!st.isFile()) return 0;
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst);
  await fsp.utimes(dst, st.atime, st.mtime).catch(() => undefined);
  return 1;
}

/** Hash of the first `length` bytes of a file (streamed). */
export async function hashPrefix(file: string, length: number): Promise<string> {
  const hash = crypto.createHash('sha256');
  if (length <= 0) return hash.digest('hex');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file, { start: 0, end: length - 1 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

/** Read up to `bytes` from the start and end of a file without loading it all. */
export async function readHeadTail(file: string, bytes: number): Promise<{ head: string; tail: string; size: number }> {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const headLen = Math.min(bytes, size);
    const headBuf = Buffer.alloc(headLen);
    await fh.read(headBuf, 0, headLen, 0);
    let tail = '';
    if (size > headLen) {
      const tailLen = Math.min(bytes, size - headLen);
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, size - tailLen);
      tail = tailBuf.toString('utf8');
    }
    return { head: headBuf.toString('utf8'), tail, size };
  } finally {
    await fh.close();
  }
}

/** Parse JSONL text, skipping broken lines (e.g. a truncated first/last line from a partial read). */
export function parseJsonLines(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* partial line */
    }
  }
  return out;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}
