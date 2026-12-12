/**
 * Swap-mode credential vault, backed by VS Code SecretStorage (encrypted with the OS keychain /
 * libsecret / DPAPI). Holds each non-live account's Claude Code credential blob + oauthAccount.
 */
import * as vscode from 'vscode';

export interface VaultEntry {
  credentials: string; // raw JSON blob, exactly as Claude Code stores it
  oauthAccount?: any;
  capturedAt: number;
}

const KEY = (id: string) => `claudeAccounts.vault.${id}`;

export class Vault {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  async get(profileId: string): Promise<VaultEntry | undefined> {
    const raw = await this.secrets.get(KEY(profileId));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as VaultEntry;
    } catch {
      return undefined;
    }
  }

  async set(profileId: string, entry: VaultEntry): Promise<void> {
    await this.secrets.store(KEY(profileId), JSON.stringify(entry));
  }

  async delete(profileId: string): Promise<void> {
    await this.secrets.delete(KEY(profileId));
  }

  onDidChange(cb: (profileId: string) => void): vscode.Disposable {
    return this.secrets.onDidChange((e) => {
      if (e.key.startsWith('claudeAccounts.vault.')) cb(e.key.slice('claudeAccounts.vault.'.length));
    });
  }
}
