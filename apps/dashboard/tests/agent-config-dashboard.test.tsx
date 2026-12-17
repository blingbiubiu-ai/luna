import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentConfigDashboardView, extractSavedRevisionTarget } from "../src/app/settings/agent-config-dashboard";

const types = [
  { type: "claude", label: "Claude", defaultResumeOnModelChange: true, allowedCustomPrefixes: ["ANTHROPIC_"], envFields: [] },
  { type: "codex", label: "Codex", defaultResumeOnModelChange: true, allowedCustomPrefixes: ["OPENAI_", "CODEX_"], envFields: [] },
] as const;

describe("AgentConfigDashboardView", () => {
  test("renders setup-required guidance and all supported types", () => {
    const html = renderToStaticMarkup(createElement(AgentConfigDashboardView, {
      status: { status: "setup_required", active: null },
      types,
      profiles: [],
      onCreate: async () => undefined,
      onTest: async () => undefined,
      onActivate: async () => undefined,
      onDelete: async () => undefined,
    }));
    expect(html).toContain("Agent setup required");
    expect(html).toContain("Claude");
    expect(html).toContain("Codex");
    expect(html).not.toContain("Codex (fixed args)");
    expect(html).toContain("添加模型");
    expect(html).toContain("手动配置 API");
    expect(html).not.toContain("<textarea");
    expect(html).toContain("Search profiles");
  });

  test("shows the active profile and gates activation on validation", () => {
    const profile = {
      id: "profile-1",
      name: "Primary Codex",
      agentType: "codex" as const,
      deletedAt: null,
      createdAt: 1,
      updatedAt: 1,
      latestRevision: {
        id: "revision-1",
        revisionNumber: 1,
        model: "gpt-5",
        executionDriver: "pty" as const,
        resumeOnModelChange: true,
        env: { OPENAI_BASE_URL: "https://api.example.test/v1" },
        secrets: { OPENAI_API_KEY: { configured: true, updatedAt: 1 } },
        configFingerprint: "fingerprint",
        validationState: "invalid",
        validationResult: { message: "Provider rejected credentials (401)" },
        validatedAt: 1,
        createdAt: 1,
      },
    };
    const html = renderToStaticMarkup(createElement(AgentConfigDashboardView, {
      status: { status: "ready", active: { profileId: "profile-1", revisionId: "revision-0", name: "Primary Codex", agentType: "codex", model: "old-active-model", resumeOnModelChange: true } },
      types,
      profiles: [profile],
      onCreate: async () => undefined,
      onTest: async () => undefined,
      onActivate: async () => undefined,
      onDelete: async () => undefined,
    }));
    expect(html).toContain("Current Agent");
    expect(html).toContain("Primary Codex");
    expect(html).toContain("gpt-5");
    expect(html).toContain("old-active-model</h2>");
    expect(html).toContain("Configured (write-only)");
    expect(html).toContain("Test connection");
    expect(html).toContain("Test the connection before activation");
    expect(html).toContain("disabled");
    expect(html).toContain("Earlier revision active");
    expect(html).toContain("Connection failed");
    expect(html).toContain("Provider rejected credentials (401)");
    expect(html).toContain("Interactive PTY (pty)");
    expect(html).toContain("Edit");
    expect(html).toContain("Delete Primary Codex");
    expect(html).toContain("Active profiles cannot be deleted");
  });

  test("extractSavedRevisionTarget resolves both create-profile and create-revision payloads", () => {
    expect(extractSavedRevisionTarget({ profile: { id: "p-1", latestRevision: { id: "r-1" } } })).toEqual({
      profileId: "p-1",
      revisionId: "r-1",
    });
    expect(extractSavedRevisionTarget({ revision: { id: "r-2", profileId: "p-1" } })).toEqual({
      profileId: "p-1",
      revisionId: "r-2",
    });
    expect(extractSavedRevisionTarget({ revision: { id: "r-3" } }, "p-fallback")).toEqual({
      profileId: "p-fallback",
      revisionId: "r-3",
    });
    expect(extractSavedRevisionTarget(undefined)).toBeNull();
  });

  test("shows read-only hint when space activation is not permitted, and enables activation for space managers without an Agent", () => {
    const profile = {
      id: "profile-ready",
      name: "Account Codex",
      agentType: "codex" as const,
      deletedAt: null,
      createdAt: 1,
      updatedAt: 1,
      latestRevision: {
        id: "revision-ready",
        revisionNumber: 1,
        model: "gpt-5",
        executionDriver: "pty" as const,
        resumeOnModelChange: true,
        env: { OPENAI_BASE_URL: "https://api.example.test/v1" },
        secrets: {},
        configFingerprint: "fingerprint",
        validationState: "validated",
        validationResult: null,
        validatedAt: 1,
        createdAt: 1,
      },
    };
    const readOnlyHtml = renderToStaticMarkup(createElement(AgentConfigDashboardView, {
      status: { status: "setup_required", active: null },
      types,
      profiles: [profile],
      canManage: false,
      onCreate: async () => undefined,
      onTest: async () => undefined,
      onDelete: async () => undefined,
    }));
    expect(readOnlyHtml).not.toContain("Agent setup required");
    expect(readOnlyHtml).toContain("当前空间尚未设置默认模型。");
    expect(readOnlyHtml).toContain("Account Codex");
    expect(readOnlyHtml).toContain("仅空间管理员可设置默认模型");

    const managerHtml = renderToStaticMarkup(createElement(AgentConfigDashboardView, {
      status: { status: "setup_required", active: null },
      types,
      profiles: [profile],
      canManage: true,
      onActivate: async () => undefined,
      onCreate: async () => undefined,
      onTest: async () => undefined,
      onDelete: async () => undefined,
    }));
    expect(managerHtml).toContain("添加模型配置并完成连接验证后，即可设为默认。");
    expect(managerHtml).toContain("设为默认");
    expect(managerHtml).not.toContain("新建启用中的智能体后即可设为默认");
  });
});
