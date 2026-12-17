import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";

const CATALOG_MARKERS = [
  Buffer.from('{\n  "models": [\n', "utf8"),
  Buffer.from('{"models":[', "utf8"),
] as const;

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

/**
 * Codex 0.167+ marks several built-in GPT models (e.g. gpt-6.1-sol, gpt-6-astra,
 * gpt-5.6-sol) with `use_responses_lite: true`, `tool_mode: "code_mode_only"`,
 * and `supports_search_tool: true`.
 * Against a standard OpenAI Responses gateway (`model_provider="luna_gateway"`):
 * - `use_responses_lite` causes Codex to omit the `tools` array entirely.
 * - `code_mode_only` hides standard tools (`exec_command`, `apply_patch`).
 * - `supports_search_tool` causes Codex TUI to emit `type: "tool_search"`, which
 *   standard Responses adapters (e.g. `trae-provider`) reject with 422
 *   `model_request_unsupported`.
 * Disabling all three aligns built-in models with unknown/custom gateway models.
 */
export function patchCodexGatewayModelCatalog(raw: unknown): {
  readonly changed: boolean;
  readonly catalog: Record<string, unknown>;
} | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.models) || record.models.length === 0) return undefined;

  let changed = false;
  const models = record.models.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const model = entry as Record<string, unknown>;
    const needsLiteOff = model.use_responses_lite === true;
    const needsDirectTools = model.tool_mode === "code_mode_only";
    const needsSearchToolOff = model.supports_search_tool === true;
    if (!needsLiteOff && !needsDirectTools && !needsSearchToolOff) return entry;
    changed = true;
    return {
      ...model,
      ...(needsLiteOff ? { use_responses_lite: false } : {}),
      ...(needsDirectTools ? { tool_mode: null } : {}),
      ...(needsSearchToolOff ? { supports_search_tool: false } : {}),
    };
  });

  return { changed, catalog: { ...record, models } };
}

function extractJsonObjectAt(binary: Buffer, start: number): string | undefined {
  const limit = Math.min(binary.length, start + MAX_CATALOG_BYTES);
  const slice = binary.subarray(start, limit).toString("utf8");
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return slice.slice(0, i + 1);
    }
  }
  return undefined;
}

export function extractEmbeddedCodexModelCatalog(binary: Buffer): Record<string, unknown> | undefined {
  for (const marker of CATALOG_MARKERS) {
    let offset = 0;
    while (offset < binary.length) {
      const idx = binary.indexOf(marker, offset);
      if (idx === -1) break;
      const jsonText = extractJsonObjectAt(binary, idx);
      if (jsonText) {
        try {
          const parsed = JSON.parse(jsonText) as unknown;
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            Array.isArray((parsed as Record<string, unknown>).models)
          ) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Continue searching if an earlier match was not valid JSON.
        }
      }
      offset = idx + marker.length;
    }
  }
  return undefined;
}

function findVendorCodexBinary(packageRoot: string): string | undefined {
  const scopeDir = join(packageRoot, "node_modules", "@openai");
  if (!existsSync(scopeDir)) return undefined;
  const archHint = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : process.arch;
  const entries = readdirSync(scopeDir).filter((name) => name.startsWith("codex-"));
  entries.sort((a, b) => Number(b.includes(archHint)) - Number(a.includes(archHint)));

  for (const pkg of entries) {
    const vendorDir = join(scopeDir, pkg, "vendor");
    if (!existsSync(vendorDir)) continue;
    for (const triple of readdirSync(vendorDir)) {
      const candidate = join(vendorDir, triple, "bin", process.platform === "win32" ? "codex.exe" : "codex");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveCodexNativeBinary(
  env?: NodeJS.ProcessEnv,
  explicitBinaryPath?: string,
): string | undefined {
  if (explicitBinaryPath) {
    return existsSync(explicitBinaryPath) ? explicitBinaryPath : undefined;
  }
  const pathValue = env?.PATH ?? process.env.PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, process.platform === "win32" ? "codex.cmd" : "codex");
    if (!existsSync(candidate)) continue;
    let resolved = candidate;
    try {
      resolved = realpathSync(candidate);
    } catch {
      // Keep unresolved path if realpath fails.
    }
    if (/\.[cm]?js$/i.test(resolved)) {
      const vendorBin = findVendorCodexBinary(dirname(dirname(resolved)));
      if (vendorBin) return vendorBin;
      continue;
    }
    return resolved;
  }
  return undefined;
}

export function prepareCodexGatewayModelCatalog(
  codexHome: string,
  env?: NodeJS.ProcessEnv,
  options?: { readonly binaryPath?: string },
): string | undefined {
  try {
    const binaryPath = resolveCodexNativeBinary(env, options?.binaryPath);
    if (!binaryPath) return undefined;

    const stat = statSync(binaryPath);
    const fingerprint = createHash("sha256")
      .update(`${binaryPath}:${stat.size}:${stat.mtimeMs}`)
      .digest("hex")
      .slice(0, 12);
    const outPath = join(codexHome, `.luna-gateway-model-catalog-v2-${fingerprint}.json`);
    if (existsSync(outPath)) return outPath;

    const extracted = extractEmbeddedCodexModelCatalog(readFileSync(binaryPath));
    if (!extracted) return undefined;
    const patched = patchCodexGatewayModelCatalog(extracted);
    if (!patched?.changed) return undefined;

    mkdirSync(codexHome, { recursive: true });
    const tmpPath = `${outPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(patched.catalog), "utf8");
    renameSync(tmpPath, outPath);
    return outPath;
  } catch {
    return undefined;
  }
}
