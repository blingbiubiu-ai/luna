import { isIP } from "node:net";

/** Normalizes an IP string (strips IPv4-mapped IPv6 prefix `::ffff:` and zone IDs). */
export function normalizeIpAddress(raw: string): string | null {
  let ip = raw.trim();
  if (!ip) return null;
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  if (ip.toLowerCase().startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  const version = isIP(ip);
  return version === 4 || version === 6 ? ip.toLowerCase() : null;
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return (
    (BigInt(parts[0]!) << 24n) |
    (BigInt(parts[1]!) << 16n) |
    (BigInt(parts[2]!) << 8n) |
    BigInt(parts[3]!)
  );
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (isIP(ip) !== 6) return null;
  const normalized = ip.toLowerCase();
  const [leftRaw, rightRaw, extra] = normalized.split("::");
  if (extra !== undefined) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const result: number[] = [];
    for (const token of tokens) {
      if (token.includes(".")) {
        const v4 = parseIpv4ToBigInt(token);
        if (v4 === null) return null;
        result.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        const val = Number.parseInt(token, 16);
        if (Number.isNaN(val) || val < 0 || val > 0xffff) return null;
        result.push(val);
      }
    }
    return result;
  };

  const left = parseSide(leftRaw ?? "");
  const right = rightRaw !== undefined ? parseSide(rightRaw) : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (rightRaw === undefined && missing !== 0)) return null;
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  return value;
}

interface ParsedRule {
  readonly version: 4 | 6;
  readonly network: bigint;
  readonly mask: bigint;
}

function parseAllowlistEntry(entry: string): ParsedRule | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  const ipPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const prefixPart = slashIdx === -1 ? undefined : trimmed.slice(slashIdx + 1);

  const normalized = normalizeIpAddress(ipPart);
  if (!normalized) return null;
  const version = isIP(normalized);
  if (version !== 4 && version !== 6) return null;

  const totalBits = version === 4 ? 32 : 128;
  let prefixLength = totalBits;
  if (prefixPart !== undefined) {
    if (!/^\d+$/.test(prefixPart)) return null;
    prefixLength = Number.parseInt(prefixPart, 10);
    if (prefixLength < 0 || prefixLength > totalBits) return null;
  }

  const addr = version === 4 ? parseIpv4ToBigInt(normalized) : parseIpv6ToBigInt(normalized);
  if (addr === null) return null;

  const totalBig = BigInt(totalBits);
  const prefixBig = BigInt(prefixLength);
  const allOnes = (1n << totalBig) - 1n;
  const mask = prefixLength === 0 ? 0n : (allOnes << (totalBig - prefixBig)) & allOnes;
  return { version, network: addr & mask, mask };
}

/** Validates an IP address or CIDR entry (e.g. `10.0.0.1`, `192.168.1.0/24`, `::1`, `2001:db8::/32`). */
export function isValidIpAllowlistEntry(entry: string): boolean {
  return parseAllowlistEntry(entry) !== null;
}

/** Returns true if `clientIp` matches any entry in `allowlist`. Empty allowlist allows all IPs. */
export function isIpAllowed(clientIp: string | null | undefined, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true;
  if (!clientIp) return false;
  const normalized = normalizeIpAddress(clientIp);
  if (!normalized) return false;
  const version = isIP(normalized);
  if (version !== 4 && version !== 6) return false;
  const clientBig = version === 4 ? parseIpv4ToBigInt(normalized) : parseIpv6ToBigInt(normalized);
  if (clientBig === null) return false;

  for (const rawEntry of allowlist) {
    const rule = parseAllowlistEntry(rawEntry);
    if (!rule || rule.version !== version) continue;
    if ((clientBig & rule.mask) === rule.network) return true;
  }
  return false;
}
