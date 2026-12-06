import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  agentTypeDescriptors,
  buildConnectionTestDockerArgs,
  materializeConnectionTestHome,
  validateAgentProfileInput,
} from "../../src/agent-config";

describe("agent type descriptors", () => {
  test("publishes the two production agent types", () => {
    expect(agentTypeDescriptors.map((item) => item.type)).toEqual([
      "claude",
      "codex",
    ]);
    expect(agentTypeDescriptors.every((item) => item.defaultResumeOnModelChange))
      .toBe(true);
  });

  test("Codex connection mode affects provider identity", () => {
    const codex = agentTypeDescriptors.find((item) => item.type === "codex")!;
    expect(
      codex.envFields.find((item) => item.key === "CODEX_PROVIDER_MODE"),
    ).toMatchObject({ sensitive: false, affectsProviderIdentity: true });
  });
});

describe("agent profile validation", () => {
  test("requires a safe base URL when Codex uses a gateway", () => {
    for (const url of ["", "file:///tmp/gateway", "https://u:p@gateway.test/v1", "https://gateway.test/v1?key=value"]) {
      expect(() => validateAgentProfileInput({
        agentType: "codex", model: "gpt-5.6-sol",
        env: { CODEX_PROVIDER_MODE: "gateway", OPENAI_BASE_URL: url },
      })).toThrow("OPENAI_BASE_URL");
    }
  });

  test("accepts known non-sensitive env and known secrets", () => {
    expect(
      validateAgentProfileInput({
        agentType: "claude",
        model: "claude-sonnet-4-6",
        env: { ANTHROPIC_BASE_URL: "https://example.test" },
        secrets: { ANTHROPIC_API_KEY: { set: "secret" } },
      }),
    ).toEqual({
      agentType: "claude",
      model: "claude-sonnet-4-6",
      executionDriver: "stdio",
      resumeOnModelChange: true,
      env: { ANTHROPIC_BASE_URL: "https://example.test" },
      configFiles: {},
      secrets: { ANTHROPIC_API_KEY: { set: "secret" } },
      customSensitiveKeys: [],
    });
  });

  test("validates executionDriver and rejects unsupported values", () => {
    expect(
      validateAgentProfileInput({
        agentType: "codex",
        model: "gpt-5",
        executionDriver: "pty",
      }).executionDriver,
    ).toBe("pty");

    expect(() =>
      validateAgentProfileInput({
        agentType: "codex",
        model: "gpt-5",
        executionDriver: "tmux",
      }),
    ).toThrow("Unsupported execution driver");
  });

  test("accepts Claude API timeout without allowing unrelated prefixes", () => {
    expect(
      validateAgentProfileInput({
        agentType: "claude",
        model: "glm-5.2[1m]",
        env: { API_TIMEOUT_MS: "3000000" },
        secrets: {},
      }).env,
    ).toEqual({ API_TIMEOUT_MS: "3000000" });

    expect(() =>
      validateAgentProfileInput({
        agentType: "claude",
        model: "glm-5.2[1m]",
        env: { API_TIMEOUT_MS_EXTRA: "3000000" },
        secrets: {},
      }),
    ).toThrow("API_TIMEOUT_MS_EXTRA");
  });

  test("rejects control variables and unrelated prefixes", () => {
    for (const key of ["PATH", "HOME", "LUNA_SERVICE_TOKEN", "AWS_SECRET_ACCESS_KEY"]) {
      expect(() =>
        validateAgentProfileInput({
          agentType: "codex",
          model: "gpt-5",
          env: { [key]: "unsafe" },
          secrets: {},
        }),
      ).toThrow(key);
    }
  });

  test("requires unknown custom variables to be explicitly sensitive", () => {
    expect(() =>
      validateAgentProfileInput({
        agentType: "codex",
        model: "gpt-5",
        env: { CODEX_VENDOR_TOKEN: "secret" },
        secrets: {},
      }),
    ).toThrow(/sensitive/i);

    expect(
      validateAgentProfileInput({
        agentType: "codex",
        model: "gpt-5",
        env: {},
        secrets: { CODEX_VENDOR_TOKEN: { set: "secret" } },
        customSensitiveKeys: ["CODEX_VENDOR_TOKEN"],
      }).customSensitiveKeys,
    ).toEqual(["CODEX_VENDOR_TOKEN"]);
  });

  test("validates optional test configFiles and materializes them under an ephemeral HOME mount", () => {
    const validated = validateAgentProfileInput({
      agentType: "claude",
      model: "claude-sonnet-4-6",
      configFiles: {
        ".claude.json": '{"hasCompletedOnboarding":true}',
        ".claude/settings.json": '{"env":{"FOO":"bar"}}',
      },
    });
    expect(validated.configFiles).toEqual({
      ".claude.json": '{"hasCompletedOnboarding":true}',
      ".claude/settings.json": '{"env":{"FOO":"bar"}}',
    });

    expect(() =>
      validateAgentProfileInput({
        agentType: "claude",
        model: "claude-sonnet-4-6",
        configFiles: { "../escape.json": "{}" },
      }),
    ).toThrow("Invalid config file path");

    expect(() =>
      validateAgentProfileInput({
        agentType: "claude",
        model: "claude-sonnet-4-6",
        configFiles: { ".claude.json": "{invalid json" },
      }),
    ).toThrow("not valid JSON");

    const base = mkdtempSync(join(tmpdir(), "luna-test-home-"));
    try {
      const homeDir = materializeConnectionTestHome(validated.configFiles, base);
      expect(readFileSync(join(homeDir, ".claude.json"), "utf8")).toBe('{"hasCompletedOnboarding":true}');
      expect(readFileSync(join(homeDir, ".claude/settings.json"), "utf8")).toBe('{"env":{"FOO":"bar"}}');
      const args = buildConnectionTestDockerArgs("test-1", {
        image: "luna-runner:latest",
        runnerType: "claude",
        model: "claude-sonnet-4-6",
        prompt: "hi",
        env: {},
        configFiles: validated.configFiles,
        timeoutMs: 60_000,
      }, undefined, homeDir);
      expect(args).toContain(`type=bind,src=${homeDir},dst=/opt/luna-test-seed,readonly`);
      expect(args).toContain("--tmpfs");
      expect(args).toContain("sh");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
