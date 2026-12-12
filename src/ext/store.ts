/**
 * Small JSON document stored in the extension's global storage folder.
 * Shared by every VS Code window; a file watcher reloads it when another window writes.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { readJsonOrUndefined, writeJsonAtomic } from '../core/fsx';
import { log } from './log';

export class JsonFileStore<T> implements vscode.Disposable {
  private value: T;
  private watcher?: fs.FSWatcher;
  private debounce?: NodeJS.Timeout;
  private lastWrite = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly emitter = new vscode.EventEmitter<T>();
  readonly onDidChange = this.emitter.event;

  constructor(readonly file: string, private readonly defaults: () => T) {
    this.value = defaults();
  }

  async load(): Promise<void> {
    const v = await readJsonOrUndefined<T>(this.file);
    this.value = v ? { ...this.defaults(), ...v } : this.defaults();
    this.watch();
  }

  get(): T {
    return this.value;
  }

  /** Serialized read-modify-write. Re-reads from disk first so concurrent windows don't clobber each other. */
  update(mutator: (draft: T) => void | Promise<void>): Promise<T> {
    const run = async () => {
      const disk = await readJsonOrUndefined<T>(this.file);
      const draft: T = disk ? { ...this.defaults(), ...disk } : this.value;
      await mutator(draft);
      this.value = draft;
      this.lastWrite = Date.now();
      await writeJsonAtomic(this.file, draft);
      this.emitter.fire(draft);
      return draft;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch((e) => log.error(`寫入 ${path.basename(this.file)} 失敗`, e));
    return p;
  }

  private watch(): void {
    if (this.watcher) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.watcher = fs.watch(path.dirname(this.file), (_evt, name) => {
        if (name && name.toString() !== path.basename(this.file)) return;
        if (Date.now() - this.lastWrite < 500) return; // our own write
        clearTimeout(this.debounce);
        this.debounce = setTimeout(async () => {
          const v = await readJsonOrUndefined<T>(this.file);
          if (!v) return;
          this.value = { ...this.defaults(), ...v };
          this.emitter.fire(this.value);
        }, 250);
      });
    } catch (err) {
      log.warn(`無法監看 ${this.file}：${err}`);
    }
  }

  dispose(): void {
    this.watcher?.close();
    clearTimeout(this.debounce);
    this.emitter.dispose();
  }
}
