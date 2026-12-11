import type { Lovelace, MissionView } from './types';

const LOVELACE_PER_ADA = 1_000_000n;

/**
 * Parse a decimal string (lovelace or tADA) into canonical lovelace string using BigInt.
 * Returns null if invalid or non-positive.
 */
export function parseAmountToLovelace(raw: string, unit: 'ada' | 'lovelace'): Lovelace | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (unit === 'lovelace') {
    if (!/^\d+$/.test(trimmed)) return null;
    const val = BigInt(trimmed);
    return val > 0n ? val.toString() : null;
  }

  // tADA decimal up to 6 fractional digits
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (!match) return null;
  const whole = BigInt(match[1]);
  const fracStr = (match[2] ?? '').padEnd(6, '0');
  const frac = BigInt(fracStr);
  const total = whole * LOVELACE_PER_ADA + frac;
  return total > 0n ? total.toString() : null;
}

/**
 * Format a canonical lovelace string as tADA with up to 6 decimals (trimmed trailing zeros).
 */
export function formatLovelaceAsAda(lovelace: Lovelace | undefined): string {
  if (!lovelace || !/^\d+$/.test(lovelace)) return '0 tADA';
  const val = BigInt(lovelace);
  const whole = val / LOVELACE_PER_ADA;
  const rem = val % LOVELACE_PER_ADA;
  if (rem === 0n) {
    return `${whole.toLocaleString()} tADA`;
  }
  const frac = rem.toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole.toLocaleString()}.${frac} tADA`;
}

export function formatLovelaceExact(lovelace: Lovelace | undefined): string {
  if (!lovelace || !/^\d+$/.test(lovelace)) return '0 lovelace';
  return `${BigInt(lovelace).toLocaleString()} lovelace`;
}

export function truncateMiddle(value: string, head = 10, tail = 8): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function formatExpiry(expiryMs: number): string {
  const diff = expiryMs - Date.now();
  if (diff <= 0) {
    return 'Expired';
  }
  const totalMinutes = Math.floor(diff / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}d ${remHours}h left`;
  }
  if (hours > 0) {
    return `${hours}h ${mins}m left`;
  }
  return `${mins}m left`;
}

export function newOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export type MissionTreeNode = {
  mission: MissionView;
  children: MissionTreeNode[];
};

export function buildMissionTree(missions: MissionView[]): MissionTreeNode[] {
  const byId = new Map<string, MissionTreeNode>();
  for (const m of missions) {
    byId.set(m.id, { mission: m, children: [] });
  }

  const roots: MissionTreeNode[] = [];
  for (const m of missions) {
    const node = byId.get(m.id)!;
    if (m.parentId && byId.has(m.parentId)) {
      byId.get(m.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (nodes: MissionTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.mission.depth !== b.mission.depth) {
        return a.mission.depth - b.mission.depth;
      }
      return b.mission.observedAt.localeCompare(a.mission.observedAt);
    });
    for (const n of nodes) {
      sortNodes(n.children);
    }
  };

  sortNodes(roots);
  return roots;
}

export type Cip30ProviderInfo = {
  key: string;
  name: string;
  icon?: string;
};

type RawCip30Wallet = {
  name?: string;
  icon?: string;
  enable?: () => Promise<{
    getUsedAddresses?: () => Promise<string[]>;
    getUnusedAddresses?: () => Promise<string[]>;
    getChangeAddress?: () => Promise<string>;
  }>;
};

export function detectCip30Wallets(): Cip30ProviderInfo[] {
  const win = window as unknown as { cardano?: Record<string, RawCip30Wallet> };
  if (!win.cardano || typeof win.cardano !== 'object') return [];
  const wallets: Cip30ProviderInfo[] = [];
  for (const [key, provider] of Object.entries(win.cardano)) {
    if (provider && typeof provider === 'object' && typeof provider.enable === 'function') {
      wallets.push({
        key,
        name: provider.name ?? key,
        icon: provider.icon,
      });
    }
  }
  return wallets;
}

export async function connectCip30Wallet(walletKey: string): Promise<{ addressHex: string | null }> {
  const win = window as unknown as { cardano?: Record<string, RawCip30Wallet> };
  const provider = win.cardano?.[walletKey];
  if (!provider?.enable) {
    throw new Error(`CIP-30 wallet "${walletKey}" not found`);
  }
  const api = await provider.enable();
  const used = (await api.getUsedAddresses?.()) ?? [];
  const unused = used.length === 0 ? ((await api.getUnusedAddresses?.()) ?? []) : [];
  const change = used.length === 0 && unused.length === 0 ? await api.getChangeAddress?.() : undefined;
  return {
    addressHex: used[0] ?? unused[0] ?? change ?? null,
  };
}
