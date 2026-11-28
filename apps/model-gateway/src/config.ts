import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_GATEWAY_MODEL_PORT = 8095;
export const DEFAULT_GATEWAY_ADMIN_PORT = 8096;

/** Gateway home: explicit, `LUNA_MODEL_GATEWAY_HOME`, then `<Service home>/model-gateway`. */
export function gatewayHome(env: Record<string, string | undefined> = process.env, explicit?: string): string {
  return explicit ?? env.LUNA_MODEL_GATEWAY_HOME ?? join(env.LUNA_HOME ?? join(homedir(), ".luna"), "model-gateway");
}

/** Service authenticates to the admin listener with this owner-only token; the gateway creates it once. */
export function adminTokenPath(home: string): string { return join(home, "admin.token"); }

export function ensureAdminToken(home: string): string {
  const path = adminTokenPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 });
  return readAdminToken(home);
}

export function readAdminToken(home: string): string {
  const path = adminTokenPath(home);
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${path} must be readable only by its owner`);
  const token = readFileSync(path, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error(`${path} does not hold a valid gateway token`);
  return token;
}
