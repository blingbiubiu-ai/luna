import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractEmbeddedCodexModelCatalog,
  patchCodexGatewayModelCatalog,
  prepareCodexGatewayModelCatalog,
} from "@luna/executor/providers/codex-gateway-catalog";
import { codexPtyAdapter } from "@luna/executor/pty/codex-pty-adapter";

describe("codex gateway model catalog override", () => {
  test("patches use_responses_lite and code_mode_only while leaving other models intact", () => {
    const raw = {
      models: [
        {
          slug: "gpt-6.1-sol",
          tool_mode: "code_mode_only",
          use_responses_lite: true,
          supports_search_tool: true,
          shell_type: "shell_command",
          context_window: 272000,
        },
        {
          slug: "gpt-5.5",
          tool_mode: null,
          use_responses_lite: false,
          shell_type: "shell_command",
        },
      ],
    };

    const result = patchCodexGatewayModelCatalog(raw);
    expect(result?.changed).toBe(true);
    const models = result?.catalog.models as Array<Record<string, unknown>>;
    expect(models[0]).toEqual({
      slug: "gpt-6.1-sol",
      tool_mode: null,
      use_responses_lite: false,
      supports_search_tool: false,
      shell_type: "shell_command",
      context_window: 272000,
    });
    expect(models[1]).toEqual(raw.models[1]);
  });

  test("returns changed=false when no model uses responses_lite or code_mode_only", () => {
    const raw = { models: [{ slug: "gpt-5.5", tool_mode: null, use_responses_lite: false }] };
    expect(patchCodexGatewayModelCatalog(raw)?.changed).toBe(false);
  });

  test("extracts embedded models.json from a binary buffer and caches patched file in codexHome", () => {
    const dir = mkdtempSync(join(tmpdir(), "luna-codex-catalog-"));
    try {
      const fakeBin = join(dir, "codex");
      const codexHome = join(dir, "codex-home");
      const embedded = JSON.stringify(
        {
          models: [
            {
              slug: "gpt-6.1-sol",
              tool_mode: "code_mode_only",
              use_responses_lite: true,
              shell_type: "shell_command",
            },
          ],
        },
        null,
        2,
      );
      const buf = Buffer.concat([
        Buffer.from("\x00\x01binary-prefix\x00"),
        Buffer.from(embedded, "utf8"),
        Buffer.from("\x00binary-suffix\x00"),
      ]);
      writeFileSync(fakeBin, buf);
      chmodSync(fakeBin, 0o755);

      const extracted = extractEmbeddedCodexModelCatalog(buf);
      expect(extracted).toBeDefined();

      const outPath = prepareCodexGatewayModelCatalog(codexHome, undefined, { binaryPath: fakeBin });
      expect(outPath).toBeDefined();
      const written = JSON.parse(readFileSync(outPath!, "utf8")) as {
        models: Array<Record<string, unknown>>;
      };
      expect(written.models[0]?.slug).toBe("gpt-6.1-sol");
      expect(written.models[0]?.use_responses_lite).toBe(false);
      expect(written.models[0]?.tool_mode).toBeNull();

      // Second call hits cache and returns the same path.
      expect(prepareCodexGatewayModelCatalog(codexHome, undefined, { binaryPath: fakeBin })).toBe(outPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("codexPtyAdapter injects model_catalog_json in gateway mode when codex binary embeds responses_lite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "luna-codex-pty-catalog-"));
    try {
      const binDir = join(dir, "bin");
      const home = join(dir, "home");
      const codexHome = join(dir, "codex-home");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(home, { recursive: true });

      const fakeBin = join(binDir, "codex");
      const embedded = JSON.stringify(
        {
          models: [
            { slug: "gpt-6.1-sol", tool_mode: "code_mode_only", use_responses_lite: true },
          ],
        },
        null,
        2,
      );
      writeFileSync(fakeBin, Buffer.concat([Buffer.from("prefix"), Buffer.from(embedded), Buffer.from("suffix")]));
      chmodSync(fakeBin, 0o755);

      const spec = await codexPtyAdapter.prepareSpawn({
        runnerType: "codex",
        cwd: dir,
        home,
        model: "gpt-6.1-sol",
        controlDir: dir,
        turnEnvFile: join(dir, "turn.env"),
        baseEnv: {
          PATH: binDir,
          HOME: home,
          CODEX_HOME: codexHome,
          CODEX_PROVIDER_MODE: "gateway",
          OPENAI_BASE_URL: "http://127.0.0.1:8095/model/v1",
          OPENAI_API_KEY: "test-key",
        },
      });

      const catalogArg = spec.args.find((arg) => arg.startsWith("model_catalog_json="));
      expect(catalogArg).toBeDefined();
      const catalogPath = JSON.parse(catalogArg!.slice("model_catalog_json=".length)) as string;
      const parsed = JSON.parse(readFileSync(catalogPath, "utf8")) as {
        models: Array<Record<string, unknown>>;
      };
      expect(parsed.models[0]?.use_responses_lite).toBe(false);
      expect(parsed.models[0]?.tool_mode).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
