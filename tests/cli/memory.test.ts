import { expect, test } from "bun:test";
import { runMemoryCli } from "@luna/cli/commands/memory";

test("memory CLI maps commands to Runner memory routes and rejects invalid input before sending", async () => {
  const requests: {method: string; path: string; body: unknown}[] = [];
  const server = Bun.serve({port: 0, async fetch(req) {
    const url = new URL(req.url);
    requests.push({method: req.method, path: url.pathname + url.search, body: req.method === "GET" || req.method === "DELETE" ? undefined : await req.json()});
    return Response.json({ok: true});
  }});
  const env = {LUNA_SERVICE_URL: `http://127.0.0.1:${server.port}`, LUNA_ACCESS_TOKEN: "test"};
  const run = (args: string[], stdin = "") => runMemoryCli(args, env, async () => stdin);
  try {
    for (const [args, stdin] of [
      [["list", "--type", "feedback", "--limit", "50"]],
      [["search", "周报", "格式", "--subject", "u1", "--archived"]],
      [["timeline", "--since", "2026-11-01", "--until", "2026-11-07", "--with", "u1", "--shadow", "s1", "--limit", "5", "--archived"]],
      [["get", "m 1"]],
      [["add", "--type", "person", "--title", "张三", "--description", "只要结论", "--subject", "u1", "--visibility", "shadow", "--force", "--stdin"], "不要过程\n"],
      [["add", "--type", "project", "--title", "t", "--description", "d", "--body", "b", "--expires", "2026-11-20", "--core", "true", "--core-scope", "heartbeat,main"]],
      [["update", "m1", "--expected-revision", "2", "--expires", "none", "--core", "false", "--core-scope", "all"]],
      [["restore", "m1", "--expected-revision", "4", "--reason", "又用到了"]],
      [["update", "m1", "--expected-revision", "2", "--body", "v2", "--reason", "改到 12 月"]],
      [["delete", "m1", "--expected-revision", "3", "--superseded-by", "m2", "--reason", "与 m2 重复"]],
      [["search", "--type", "feedback", "周报", "--archived", "格式"]],
      [["update", "m1", "--expected-revision", "2", "--type", "project", "--subject", "none"]],
      [["update", "m1", "--expected-revision", "3", "--reason", "局部替换", "--replace-old", "我是景小白，", "--replace-new", "我是", "--replace-old", "旧句", "--replace-new", ""]],
    ] as [string[], string?][]) expect((await run(args, stdin)).status).toBe("ok");
    expect(requests).toEqual([
      {method: "GET", path: "/api/runner/memory?type=feedback&limit=50", body: undefined},
      {method: "GET", path: `/api/runner/memory/search?q=${encodeURIComponent("周报 格式").replace(/%20/g, "+")}&subject=u1&archived=true`, body: undefined},
      {method: "GET", path: `/api/runner/memory/timeline?since=${Date.parse("2026-11-01T00:00:00Z")}&until=${Date.parse("2026-11-07T23:59:59Z")}&shadow=s1&with=u1&limit=5&archived=true`, body: undefined},
      {method: "GET", path: "/api/runner/memory/m%201", body: undefined},
      {method: "POST", path: "/api/runner/memory", body: {type: "person", title: "张三", description: "只要结论", subjectId: "u1", visibility: "shadow", body: "不要过程\n", force: true}},
      {method: "POST", path: "/api/runner/memory", body: {type: "project", title: "t", description: "d", body: "b", expiresAt: Date.parse("2026-11-20T23:59:59Z"), core: true, coreScopes: ["heartbeat", "main"]}},
      {method: "PUT", path: "/api/runner/memory/m1", body: {expiresAt: null, core: false, coreScopes: null, expectedRevision: 2}},
      {method: "POST", path: "/api/runner/memory/m1/restore", body: {expectedRevision: 4, reason: "又用到了"}},
      {method: "PUT", path: "/api/runner/memory/m1", body: {body: "v2", reason: "改到 12 月", expectedRevision: 2}},
      {method: "DELETE", path: `/api/runner/memory/m1?expectedRevision=3&supersededBy=m2&reason=${encodeURIComponent("与 m2 重复").replace(/%20/g, "+")}`, body: undefined},
      {method: "GET", path: `/api/runner/memory/search?q=${encodeURIComponent("周报 格式").replace(/%20/g, "+")}&type=feedback&archived=true`, body: undefined},
      {method: "PUT", path: "/api/runner/memory/m1", body: {type: "project", subjectId: null, expectedRevision: 2}},
      {method: "PUT", path: "/api/runner/memory/m1", body: {replace: [{old: "我是景小白，", new: "我是"}, {old: "旧句", new: ""}], reason: "局部替换", expectedRevision: 3}},
    ]);
    for (const args of [
      ["search"], ["search", "--type", "feedback"], ["get"], ["update", "m1", "--body", "x"], ["update", "m1", "--expected-revision", "0"],
      ["delete", "m1"], ["add", "--body", "a", "--stdin"], ["unknown"], ["restore", "m1"],
      ["update", "m1", "--expected-revision", "1", "--expires", "soon"], ["update", "m1", "--expected-revision", "1", "--core", "yes"],
      ["update", "m1", "--expected-revision", "1", "--core-scope", "unknown"],
      ["update", "m1", "--expected-revision", "1", "--body", "full", "--replace-old", "a", "--replace-new", "b"],
      ["update", "m1", "--expected-revision", "1", "--stdin", "--replace-old", "a", "--replace-new", "b"],
      ["update", "m1", "--expected-revision", "1", "--replace-old", "a"],
      ["update", "m1", "--expected-revision", "1", "--replace-old", "", "--replace-new", "b"],
      ["add", "--type", "project", "--title", "t", "--description", "d", "--replace-old", "a", "--replace-new", "b"],
    ]) expect(await run(args)).toMatchObject({status: "error", code: "invalid_memory_command"});
    expect(requests).toHaveLength(13);
    const before = Date.now();
    expect((await run(["timeline", "--since", "7d"])).status).toBe("ok");
    const since = Number(new URL("http://x" + requests.at(-1)!.path).searchParams.get("since"));
    expect(Math.abs(before - 7 * 86_400_000 - since)).toBeLessThan(5000);
    expect(await run(["timeline", "--since", "lately"])).toMatchObject({status: "error", code: "invalid_memory_command"});
    expect((await run(["help"])).output).toContain("luna memory search");
  } finally { server.stop(true); }
});
