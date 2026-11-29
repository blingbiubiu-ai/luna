import { createHash } from "node:crypto";
// Docker's default profile, copied unchanged from moby v28.0.0 profiles/seccomp/default.json.
import dockerDefault from "./seccomp-default.json";

/** `_IOW('X', 32, struct fsxattr)`: sets a file's attributes, including its XFS project ID. */
export const FS_IOC_FSSETXATTR = 0x401c5820n;
const U64 = (1n << 64n) - 1n;
const U32 = (1n << 32n) - 1n;

interface SeccompArg { index: number; value: bigint; valueTwo?: bigint; op: "SCMP_CMP_LT" | "SCMP_CMP_MASKED_EQ" }
export interface SeccompRule { names: string[]; action: string; args?: SeccompArg[] | null; [key: string]: unknown }

/**
 * ioctl rules allowing every command except FS_IOC_FSSETXATTR, so the owner of a file cannot move
 * it out of its quota project. Only ALLOW rules work: any matching ALLOW wins over an ERRNO rule,
 * and libseccomp keeps one comparison per argument. The kernel truncates `cmd` to 32 bits while
 * seccomp sees all 64, so every rule also requires the upper 32 bits to be zero: `cmd < X`, and
 * (X, 2^32) split into aligned blocks matched with MASKED_EQ.
 */
export function ioctlAllowRules(denied = FS_IOC_FSSETXATTR): SeccompRule[] {
  const rule = (arg: SeccompArg): SeccompRule => ({ names: ["ioctl"], action: "SCMP_ACT_ALLOW", args: [arg] });
  const rules = [rule({ index: 1, value: denied, op: "SCMP_CMP_LT" })];
  for (let start = denied + 1n; start <= U32;) {
    let bits = 0n;
    while (bits < 32n && start % (1n << (bits + 1n)) === 0n && start + (1n << (bits + 1n)) - 1n <= U32) bits += 1n;
    // runc passes `value` as the mask and `valueTwo` as the masked value.
    rules.push(rule({ index: 1, value: U64 & ~((1n << bits) - 1n), valueTwo: start, op: "SCMP_CMP_MASKED_EQ" }));
    start += 1n << bits;
  }
  return rules;
}

/** Docker's default profile with unconditional ioctl replaced by `ioctlAllowRules`, as JSON. */
export function hostedSeccompProfile(base: { syscalls: SeccompRule[] } & Record<string, unknown> = dockerDefault as never): string {
  const syscalls = base.syscalls.map(rule => rule.action === "SCMP_ACT_ALLOW" && !rule.args?.length && rule.names.includes("ioctl")
    ? { ...rule, names: rule.names.filter(name => name !== "ioctl") } : rule);
  // 64-bit masks exceed JSON numbers in JavaScript; write them as exact integer literals.
  return JSON.stringify({ ...base, syscalls: [...syscalls, ...ioctlAllowRules()] }, (_key, value) => typeof value === "bigint" ? `\u0000u64:${value}` : value)
    .replace(/"\\u0000u64:(\d+)"/g, "$1");
}

export function profileName(profile: string): string {
  return `hosted-seccomp-${createHash("sha256").update(profile).digest("hex").slice(0, 12)}.json`;
}
