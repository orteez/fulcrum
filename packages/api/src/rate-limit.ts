import net from 'node:net';

/**
 * Minimal in-process fixed-window rate limiter (ADR-0015, hardened in ADR-0018 and its amendment).
 * Per-process state only: with N replicas the effective ceiling is N x limit, which is acceptable
 * for abuse protection; strict global quotas belong in a reverse proxy.
 */
export interface RateLimitDecision {
  allowed: boolean;
  /** Whole seconds until the current window resets (always >= 1 when blocked). */
  retryAfterSec: number;
}

/** All keys that cannot get a tracked slot while the map is saturated with actively limited clients share this one. */
const OVERFLOW_KEY = '\u0000overflow';
/** Bound on how many least-recently-seen entries one eviction inspects, so a flood cannot make `check` O(n). */
const EVICTION_SCAN = 256;

/**
 * Normalizes a client address into a limiter key. IPv6 clients are grouped by their /64 (the smallest
 * block an ISP/host hands out), so rotating through the 2^64 addresses of one network cannot mint a fresh
 * bucket per request; IPv4-mapped IPv6 collapses to the IPv4 address.
 */
export function rateLimitKey(ip: string): string {
  const bare = ip.split('%')[0] ?? ip; // strip a zone id such as fe80::1%eth0
  if (net.isIPv4(bare)) return bare;
  if (!net.isIPv6(bare)) return ip.slice(0, 64); // unknown shape (unix socket, test inject): keep, but bounded
  const groups = expandIpv6(bare);
  if (!groups) return bare;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/** Expands any valid IPv6 literal (including `::` and a trailing dotted IPv4) into its 8 numeric hextets. */
function expandIpv6(ip: string): number[] | undefined {
  let text = ip;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return undefined;
    text = `${text.slice(0, lastColon + 1)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return undefined;
  const hextets = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest].map((h) =>
    parseInt(h, 16),
  );
  return hextets.length === 8 && hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? hextets : undefined;
}

interface Entry {
  count: number;
  windowStart: number;
}

export class FixedWindowRateLimiter {
  /** Insertion order == least-recently-seen first (every `check` re-inserts the key at the end). */
  private readonly hits = new Map<string, Entry>();
  private nextSweepAt = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    /** Hard cap on tracked keys so an attacker rotating source addresses cannot grow memory unboundedly. */
    private readonly maxKeys = 10_000,
  ) {}

  get size(): number {
    return this.hits.size;
  }

  check(key: string, now = Date.now()): RateLimitDecision {
    this.sweep(now);
    let entry = this.hits.get(key);
    if (!entry && this.hits.size >= this.maxKeys && !this.evictOne(now)) {
      // Every tracked client is currently limited: never evict one of those (that would hand an attacker a
      // reset by flooding fresh keys). New keys share one bucket, so a flood limits itself collectively.
      key = OVERFLOW_KEY;
      entry = this.hits.get(key);
    }
    if (!entry || now - entry.windowStart >= this.windowMs) {
      entry = { count: 0, windowStart: now };
    }
    // Re-insert so the map stays ordered by last seen (LRU).
    this.hits.delete(key);
    this.hits.set(key, entry);
    entry.count += 1;
    const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + this.windowMs - now) / 1000));
    return { allowed: entry.count <= this.limit, retryAfterSec };
  }

  /**
   * Frees one slot by dropping the least-recently-seen client that is NOT currently limited (an expired
   * window counts as not limited). Returns false when the scanned prefix holds only limited clients.
   */
  private evictOne(now: number): boolean {
    let scanned = 0;
    for (const [key, entry] of this.hits) {
      if (key !== OVERFLOW_KEY && (entry.count < this.limit || now - entry.windowStart >= this.windowMs)) {
        this.hits.delete(key);
        return true;
      }
      if (++scanned >= EVICTION_SCAN) break;
    }
    return false;
  }

  /** Drops expired windows at most once per window so the map is bounded by active clients. */
  private sweep(now: number): void {
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + this.windowMs;
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
  }
}
