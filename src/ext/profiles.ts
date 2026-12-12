import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { AccountIdentity, mergeIdentity } from '../core/accountInfo';
import { HandoffEvent, ownershipRanges } from '../core/localStats';
import { defaultConfigDir, isDefaultConfigDir, normalizeDir, samePath } from '../core/paths';
import { config } from './config';
import { JsonFileStore } from './store';

export interface Profile {
  id: string;
  label: string;
  configDir: string;
  colorIndex: number;
  identity?: AccountIdentity;
  createdAt: number;
  lastUsedAt?: number;
  /** swap mode: credentials saved in SecretStorage */
  vault?: boolean;
}

interface ProfilesDoc {
  version: 1;
  profiles: Profile[];
  swapActiveId?: string;
  lastActiveId?: string;
  handoffs: HandoffEvent[];
}

export interface WorkspaceBinding {
  profileId: string;
  lock: boolean;
}

const WS_ACTIVE = 'claudeAccounts.activeProfileId';
const WS_BINDING = 'claudeAccounts.binding';

/** Swap-mode entries (all on ~/.claude), other than the default one, that never had a login saved. */
function abandonedSwapEntries(profiles: Profile[]): Profile[] {
  const def = profiles.find((p) => isDefaultConfigDir(p.configDir));
  return profiles.filter((p) => p !== def && isDefaultConfigDir(p.configDir) && !p.vault && !p.identity?.accountUuid && !p.identity?.email);
}

export class ProfileRegistry implements vscode.Disposable {
  private readonly store: JsonFileStore<ProfilesDoc>;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.store = new JsonFileStore<ProfilesDoc>(path.join(context.globalStorageUri.fsPath, 'profiles.json'), () => ({
      version: 1,
      profiles: [],
      handoffs: [],
    }));
    this.subs.push(this.store, this.store.onDidChange(() => this.emitter.fire()));
  }

  async init(): Promise<void> {
    await this.store.load();
    if (!this.list().some((p) => isDefaultConfigDir(p.configDir))) {
      // Checked again inside the locked update so two windows starting together don't both create it.
      await this.store.update((d) => {
        if (d.profiles.some((p) => isDefaultConfigDir(p.configDir))) return;
        const used = new Set(d.profiles.map((x) => x.colorIndex));
        let ci = 0;
        while (used.has(ci)) ci++;
        d.profiles.unshift({ id: crypto.randomUUID(), label: '預設（~/.claude）', configDir: defaultConfigDir(), colorIndex: ci, createdAt: Date.now() });
      });
    }
    // A swap-mode account is created right before its login. If that login never completed (1.1.0 kept
    // it; or VS Code closed meanwhile) it stayed behind — hidden everywhere since nothing was saved,
    // yet still holding its name.
    if (abandonedSwapEntries(this.list()).length) {
      await this.store.update((d) => {
        const drop = new Set(abandonedSwapEntries(d.profiles));
        d.profiles = d.profiles.filter((p) => !drop.has(p));
      });
    }
  }

  list(): Profile[] {
    return this.store.get().profiles;
  }

  /** Profiles usable in the current mode (swap mode needs saved credentials, except the live one). */
  usable(): Profile[] {
    if (config.mode === 'isolated') {
      // Accounts added in swap mode all live in ~/.claude; in isolated mode only one profile can own that dir.
      const def = this.defaultProfile()?.id;
      return this.list().filter((p) => !isDefaultConfigDir(p.configDir) || p.id === def);
    }
    const active = this.activeId();
    return this.list().filter((p) => p.vault || p.id === active);
  }

  get(id: string | undefined): Profile | undefined {
    return id ? this.list().find((p) => p.id === id) : undefined;
  }

  byDir(dir: string): Profile | undefined {
    return this.list().find((p) => samePath(p.configDir, dir));
  }

  byIdentity(id: AccountIdentity | undefined): Profile | undefined {
    if (!id) return undefined;
    const sameOrg = (p: Profile) => !id.organizationUuid || !p.identity?.organizationUuid || p.identity.organizationUuid === id.organizationUuid;
    if (id.accountUuid) {
      const m = this.list().find((p) => p.identity?.accountUuid === id.accountUuid && sameOrg(p));
      if (m) return m;
    }
    if (id.email) return this.list().find((p) => p.identity?.email?.toLowerCase() === id.email!.toLowerCase() && sameOrg(p));
    return undefined;
  }

  defaultProfile(): Profile {
    return this.list().find((p) => isDefaultConfigDir(p.configDir)) ?? this.list()[0];
  }

  async add(p: { label: string; configDir: string; identity?: AccountIdentity; vault?: boolean }): Promise<Profile> {
    const created: Profile = {
      id: crypto.randomUUID(),
      label: p.label,
      configDir: normalizeDir(p.configDir),
      colorIndex: 0,
      identity: p.identity,
      createdAt: Date.now(),
      vault: p.vault,
    };
    await this.store.update((d) => {
      const used = new Set(d.profiles.map((x) => x.colorIndex));
      let ci = 0;
      while (used.has(ci)) ci++;
      created.colorIndex = ci;
      d.profiles.push(created);
    });
    return created;
  }

  async update(id: string, patch: Partial<Omit<Profile, 'id'>>): Promise<void> {
    await this.store.update((d) => {
      const p = d.profiles.find((x) => x.id === id);
      if (!p) return;
      if (patch.identity) patch = { ...patch, identity: mergeIdentity(p.identity, patch.identity) };
      Object.assign(p, patch);
    });
  }

  async remove(id: string): Promise<void> {
    await this.store.update((d) => {
      d.profiles = d.profiles.filter((x) => x.id !== id);
      if (d.swapActiveId === id) d.swapActiveId = undefined;
      if (d.lastActiveId === id) d.lastActiveId = undefined;
    });
    if (this.context.workspaceState.get(WS_ACTIVE) === id) await this.context.workspaceState.update(WS_ACTIVE, undefined);
    if (this.binding()?.profileId === id) await this.setBinding(undefined);
  }

  // ─── Active account ────────────────────────────────────────────────────────

  activeId(): string {
    const doc = this.store.get();
    const exists = (id: string | undefined) => !!id && doc.profiles.some((p) => p.id === id);
    if (config.mode === 'swap') return exists(doc.swapActiveId) ? doc.swapActiveId! : this.defaultProfile()?.id;
    const b = this.binding();
    if (b?.lock && exists(b.profileId)) return b.profileId;
    const ws = this.context.workspaceState.get<string>(WS_ACTIVE);
    if (exists(ws)) return ws!;
    if (b && exists(b.profileId)) return b.profileId;
    const fromSetting = this.resolveSettingBinding();
    if (fromSetting) return fromSetting.id;
    if (exists(doc.lastActiveId)) return doc.lastActiveId!;
    return this.defaultProfile()?.id;
  }

  active(): Profile {
    return this.get(this.activeId()) ?? this.defaultProfile();
  }

  async setActive(id: string): Promise<void> {
    if (config.mode === 'isolated') await this.context.workspaceState.update(WS_ACTIVE, id);
    await this.store.update((d) => {
      d.lastActiveId = id;
      if (config.mode === 'swap') d.swapActiveId = id;
      const p = d.profiles.find((x) => x.id === id);
      if (p) p.lastUsedAt = Date.now();
    });
  }

  resolveSettingBinding(): Profile | undefined {
    const v = config.workspaceAccountSetting;
    if (!v) return undefined;
    return this.get(v) ?? this.list().find((p) => p.label === v || p.identity?.email === v);
  }

  binding(): WorkspaceBinding | undefined {
    const b = this.context.workspaceState.get<WorkspaceBinding>(WS_BINDING);
    if (b && this.get(b.profileId)) return b;
    const s = this.resolveSettingBinding();
    return s ? { profileId: s.id, lock: false } : undefined;
  }

  async setBinding(b: WorkspaceBinding | undefined): Promise<void> {
    await this.context.workspaceState.update(WS_BINDING, b);
    this.emitter.fire();
  }

  // ─── Handoff log (for attributing copied history in local stats) ──────────

  async recordHandoff(e: HandoffEvent): Promise<void> {
    await this.store.update((d) => {
      d.handoffs = [...(d.handoffs ?? []), e].slice(-500);
    });
  }

  ownership(profileDir: string): (sessionId: string) => Array<[number, number]> | undefined {
    const events = this.store.get().handoffs ?? [];
    return (sid) => ownershipRanges(events, sid, profileDir, (a, b) => samePath(a, b));
  }

  dispose(): void {
    this.subs.forEach((s) => s.dispose());
    this.emitter.dispose();
  }
}
