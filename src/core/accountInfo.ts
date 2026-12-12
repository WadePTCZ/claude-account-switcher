/** Account identity, from Claude Code's global config (`oauthAccount`) or the OAuth profile endpoint. */
import * as fsp from 'fs/promises';
import { globalConfigFile } from './paths';
import { readJsonOrUndefined, writeFileAtomic } from './fsx';

export interface AccountIdentity {
  accountUuid?: string;
  email?: string;
  displayName?: string;
  organizationUuid?: string;
  organizationName?: string;
  organizationRole?: string;
  organizationType?: string;
  billingType?: string;
  subscriptionType?: string; // pro | max | team | enterprise ...
  rateLimitTier?: string;
}

export function identityFromOAuthAccount(o: any): AccountIdentity | undefined {
  if (!o || typeof o !== 'object') return undefined;
  const id: AccountIdentity = {
    accountUuid: str(o.accountUuid),
    email: str(o.emailAddress),
    displayName: str(o.displayName),
    organizationUuid: str(o.organizationUuid),
    organizationName: str(o.organizationName),
    organizationRole: str(o.organizationRole),
    organizationType: str(o.organizationType),
    billingType: str(o.billingType),
  };
  return id.accountUuid || id.email ? id : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

export async function readGlobalConfig(configDir: string): Promise<any | undefined> {
  return readJsonOrUndefined(globalConfigFile(configDir));
}

export async function readOAuthAccountRaw(configDir: string): Promise<any | undefined> {
  return (await readGlobalConfig(configDir))?.oauthAccount ?? undefined;
}

export async function readIdentity(configDir: string): Promise<AccountIdentity | undefined> {
  return identityFromOAuthAccount(await readOAuthAccountRaw(configDir));
}

/**
 * Swap mode: replace `oauthAccount` in the global config, keeping every other key.
 * Claude Code rewrites this file often, so the read-modify-write window is kept tiny.
 */
export async function writeOAuthAccount(configDir: string, oauthAccount: any | undefined): Promise<void> {
  const file = globalConfigFile(configDir);
  let json: any = {};
  try {
    json = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`無法解析 ${file}，為避免覆寫已中止：${err?.message ?? err}`);
  }
  if (oauthAccount === undefined) delete json.oauthAccount;
  else json.oauthAccount = oauthAccount;
  await writeFileAtomic(file, JSON.stringify(json, null, 2));
}

/** Map the OAuth /profile response to an identity. Shape is defensive — the endpoint is undocumented. */
export function identityFromProfileResponse(p: any): AccountIdentity | undefined {
  if (!p || typeof p !== 'object') return undefined;
  const a = p.account ?? {};
  const o = p.organization ?? {};
  const orgType: string | undefined = str(o.organization_type);
  const id: AccountIdentity = {
    accountUuid: str(a.uuid),
    email: str(a.email_address) ?? str(a.email),
    displayName: str(a.display_name) ?? str(a.full_name),
    organizationUuid: str(o.uuid),
    organizationName: str(o.name),
    organizationType: orgType,
    billingType: str(o.billing_type),
    rateLimitTier: str(o.rate_limit_tier),
    subscriptionType: subscriptionFromOrgType(orgType),
  };
  return id.accountUuid || id.email ? id : undefined;
}

export function subscriptionFromOrgType(t: string | undefined): string | undefined {
  if (!t) return undefined;
  const s = t.toLowerCase();
  if (s.includes('enterprise')) return 'enterprise';
  if (s.includes('team')) return 'team';
  if (s.includes('max')) return 'max';
  if (s.includes('pro')) return 'pro';
  return undefined;
}

export function planLabel(sub: string | undefined, tier?: string): string {
  const s = (sub ?? '').toLowerCase();
  const t = (tier ?? '').toLowerCase();
  if (s === 'max' || t.includes('max')) {
    if (t.includes('20x')) return 'Max 20x';
    if (t.includes('5x')) return 'Max 5x';
    return 'Max';
  }
  if (s === 'pro') return 'Pro';
  if (s === 'team') return t.includes('premium') ? 'Team Premium' : 'Team';
  if (s === 'enterprise') return 'Enterprise';
  return sub ? sub : '未知方案';
}

export function isOrgPlan(sub: string | undefined): boolean {
  return sub === 'team' || sub === 'enterprise';
}

/**
 * Same login = the same Anthropic account (uuid, else email) in the same organization. One person's
 * Pro and Team memberships are different organizations — separate logins with separate quotas.
 * An organization unknown on either side counts as the same (as in ProfileRegistry.byIdentity).
 */
export function sameLogin(a: AccountIdentity | undefined, b: AccountIdentity | undefined): boolean {
  if (!a || !b) return false;
  const account = a.accountUuid && b.accountUuid ? a.accountUuid === b.accountUuid : !!a.email && !!b.email && a.email.toLowerCase() === b.email.toLowerCase();
  return account && (!a.organizationUuid || !b.organizationUuid || a.organizationUuid === b.organizationUuid);
}

export function mergeIdentity(...parts: (AccountIdentity | undefined)[]): AccountIdentity | undefined {
  const out: AccountIdentity = {};
  let any = false;
  for (const p of parts) {
    if (!p) continue;
    for (const [k, v] of Object.entries(p)) {
      if (v !== undefined && v !== null && v !== '') {
        (out as any)[k] = v;
        any = true;
      }
    }
  }
  return any ? out : undefined;
}
