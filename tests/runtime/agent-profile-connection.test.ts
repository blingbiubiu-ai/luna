import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AgentProfileConnectionTester,
  buildConnectionTestDockerArgs,
  type AgentConnectionTestRequest,
} from "../../src/agent-config";
import { materializeConnectionTestRuntime } from "../../src/agent-config/agent-profile-connection-tester";

describe("AgentProfileConnectionTester", () => {
  test("keeps stdin attached for the one-shot worker protocol", () => {
    const args = buildConnectionTestDockerArgs("test-container", {
      image: "luna-runner:latest",
      runnerType: "codex",
      model: "gpt-5",
      prompt: "test",
      env: {},
      timeoutMs: 60_000,
    });
    expect(args.slice(0, 3)).toEqual(["docker", "run", "-i"]);
    expect(args).not.toContain("-v");
    expect(args).toContain(
      "/luna-runner/agent-profile-test:rw,size=256m,uid=1000,gid=1000",
    );
    expect(args).toContain("HOME=/luna-runner/agent-profile-test");
    expect(args).toContain("LUNA_RUNNER_HOME=/luna-runner/agent-profile-test");
    expect(args[args.indexOf("-w") + 1]).toBe("/luna-runner/agent-profile-test");
    expect(args[args.indexOf("--entrypoint") + 1]).toBe("bun");
    expect(args.slice(-2)).toEqual(["luna-runner:latest", "/app/agent-runner/dist/job-main.js"]);

    const ptyArgs = buildConnectionTestDockerArgs(
      "test-pty-container",
      {
        image: "luna-runner:latest",
        runnerType: "claude",
        executionDriver: "pty",
        model: "claude-sonnet-4-6",
        prompt: "test",
        env: {},
        timeoutMs: 60_000,
      },
      "/host/executor/dist",
    );
    expect(ptyArgs).toContain("type=bind,src=/host/executor/dist,dst=/opt/luna-runtime/current,readonly");
    expect(ptyArgs.slice(-2)).toEqual(["luna-runner:latest", "/opt/luna-runtime/current/job-main.js"]);
  });

  test("uses a disposable one-shot runner request without business operations", async () => {
    let captured: AgentConnectionTestRequest | undefined;
    const tester = new AgentProfileConnectionTester({
      execute: async (request) => {
        captured = request;
        return { success: true, output: "LUNA_AGENT_PROFILE_OK" };
      },
    });

    const result = await tester.testSnapshot({
      profileId: "profile",
      revisionId: "revision",
      agentType: "codex",
      model: "gpt-5",
      resumeOnModelChange: true,
      env: { OPENAI_API_KEY: "secret" },
      providerFingerprint: "provider",
      modelFingerprint: "model",
      configFingerprint: "config",
    });

    expect(result).toEqual({ success: true, message: "Connection succeeded" });
    expect(captured).toMatchObject({
      image: "luna-runner:latest",
      runnerType: "codex",
      model: "gpt-5",
      timeoutMs: 60_000,
      env: { OPENAI_API_KEY: "secret" },
    });
    expect(captured?.prompt).toContain("LUNA_AGENT_PROFILE_OK");
    expect(captured).not.toHaveProperty("sessionId");
    expect(JSON.stringify(captured)).not.toContain("LUNA_ACCESS_TOKEN");
  });

  test("scrubs submitted secrets from failures and unwraps runner error envelopes", async () => {
    const tester = new AgentProfileConnectionTester({
      execute: async () => ({
        success: false,
        output: [
          "---LUNA_OUTPUT_START---",
          JSON.stringify({ status: "error", error: "Provider rejected token secret-value (401)" }),
          "---LUNA_OUTPUT_END---",
          "WARNING: platform mismatch",
        ].join("\n"),
      }),
    });
    const result = await tester.testSnapshot({
      profileId: "p",
      revisionId: "r",
      agentType: "claude",
      model: "model",
      resumeOnModelChange: true,
      env: { ANTHROPIC_API_KEY: "secret-value" },
      providerFingerprint: "p",
      modelFingerprint: "m",
      configFingerprint: "c",
    });
    expect(result.success).toBe(false);
    expect(result.message).toBe("Provider rejected token [REDACTED] (401)");
    expect(result.message).not.toContain("secret-value");
    expect(result.message).not.toContain("LUNA_OUTPUT_START");
  });

  test("mounts runtime dist for stdio as well as pty and materializes bundled job-main.js with readable permissions", () => {
    const stdioMounted = buildConnectionTestDockerArgs(
      "test-stdio-mounted",
      {
        image: "luna-runner-developer:latest",
        runnerType: "codex",
        model: "deepseek-v4.1-flash",
        prompt: "test",
        env: {},
        timeoutMs: 60_000,
      },
      "/host/runtime/abc",
    );
    expect(stdioMounted).toContain("type=bind,src=/host/runtime/abc,dst=/opt/luna-runtime/current,readonly");
    expect(stdioMounted.slice(-2)).toEqual(["luna-runner-developer:latest", "/opt/luna-runtime/current/job-main.js"]);

    const root = mkdtempSync(join(tmpdir(), "luna-conn-test-runtime-"));
    try {
      const first = materializeConnectionTestRuntime("console.log('v1');", root);
      const second = materializeConnectionTestRuntime("console.log('v1');", root);
      expect(second).toBe(first);
      expect(readFileSync(join(first, "job-main.js"), "utf8")).toBe("console.log('v1');");
      expect(statSync(join(first, "job-main.js")).mode & 0o444).toBe(0o444);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
