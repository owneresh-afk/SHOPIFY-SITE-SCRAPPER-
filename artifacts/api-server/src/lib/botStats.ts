/**
 * In-memory user tracking and stats for the Shopify scraper bot.
 * Persists for the lifetime of the process only.
 */

export interface UserRecord {
  userId: number;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
  firstSeen: number;
  lastSeen: number;
  totalCommands: number;
  lastCommand: string | null;
  totalScrapes: number;
  totalSitesFound: number;
}

export interface ActiveScanRecord {
  chatId: number;
  userId: number;
  username: string | null;
  firstName: string | null;
  startedAt: number;
  target: number;
  genre: string | null;
  sureship: boolean;
  scanned: number;
  found: number;
}

export interface BotStats {
  startedAt: number;
  totalCommands: number;
  totalScrapes: number;
  totalSitesFound: number;
  totalCandidatesScanned: number;
}

const users = new Map<number, UserRecord>();
const activeScans = new Map<string, ActiveScanRecord>();
const stats: BotStats = {
  startedAt: Date.now(),
  totalCommands: 0,
  totalScrapes: 0,
  totalSitesFound: 0,
  totalCandidatesScanned: 0,
};

interface UserUpdateInput {
  userId: number;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  command?: string | null;
}

export function recordInteraction(input: UserUpdateInput): UserRecord {
  const now = Date.now();
  const existing = users.get(input.userId);
  if (existing) {
    existing.lastSeen = now;
    existing.username = input.username ?? existing.username;
    existing.firstName = input.firstName ?? existing.firstName;
    existing.lastName = input.lastName ?? existing.lastName;
    if (input.command) {
      existing.totalCommands += 1;
      existing.lastCommand = input.command;
      stats.totalCommands += 1;
    }
    return existing;
  }
  const fresh: UserRecord = {
    userId: input.userId,
    username: input.username ?? null,
    firstName: input.firstName ?? null,
    lastName: input.lastName ?? null,
    firstSeen: now,
    lastSeen: now,
    totalCommands: input.command ? 1 : 0,
    lastCommand: input.command ?? null,
    totalScrapes: 0,
    totalSitesFound: 0,
  };
  if (input.command) stats.totalCommands += 1;
  users.set(input.userId, fresh);
  return fresh;
}

export function recordScrapeStart(scan: ActiveScanRecord): void {
  activeScans.set(String(scan.chatId), scan);
}

export function updateScrapeProgress(
  chatId: number,
  scanned: number,
  found: number,
): void {
  const rec = activeScans.get(String(chatId));
  if (!rec) return;
  rec.scanned = scanned;
  rec.found = found;
}

export function recordScrapeFinish(
  chatId: number,
  userId: number,
  found: number,
  scanned: number,
): void {
  activeScans.delete(String(chatId));
  stats.totalScrapes += 1;
  stats.totalSitesFound += found;
  stats.totalCandidatesScanned += scanned;
  const u = users.get(userId);
  if (u) {
    u.totalScrapes += 1;
    u.totalSitesFound += found;
  }
}

export function listActiveScans(): ActiveScanRecord[] {
  return [...activeScans.values()].sort((a, b) => a.startedAt - b.startedAt);
}

export function listUsers(limit = 50, sortBy: "lastSeen" | "totalCommands" = "lastSeen"): UserRecord[] {
  const all = [...users.values()];
  all.sort((a, b) =>
    sortBy === "lastSeen"
      ? b.lastSeen - a.lastSeen
      : b.totalCommands - a.totalCommands,
  );
  return all.slice(0, limit);
}

export function getUser(userId: number): UserRecord | undefined {
  return users.get(userId);
}

export function getStats(): BotStats {
  return { ...stats };
}

export function getUserCount(): number {
  return users.size;
}

export function getActiveScanCount(): number {
  return activeScans.size;
}

export function getAllUserIds(): number[] {
  return [...users.keys()];
}
