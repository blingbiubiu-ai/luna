import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runWorkerCli } from "../../apps/worker/src/cli";
import { readWorkerLocalConfig, WorkerBindingConfig } from "../../apps/worker/src/config";

test("init is local; bind preserves execution settings and start requires a binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "luna-init-bind-"));
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests++;
    expect(await request.json()).toEqual({ code: "test-code" });
    expect(request.headers.has("authorization")).toBe(false);
    return Response.json({ workerId: "remote", runtimeId: "runtime", token: "t".repeat(43), projectId: "server-project" });
  }});
  try {
    const home = join(root, "worker"), bin = join(root, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho sha256:${"a".repeat(64)}\n`, { mode: 0o755 });
    const args = ["--home", home], env = { PATH: bin, LUNA_WORKER_BIND_CODE: "test-code" };
    expect((await runWorkerCli(["bind", "--service", server.url.origin, ...args], env)).code).toBe("worker_not_initialized");
    expect((await runWorkerCli(["init", "--image", "custom:android", "--port", "8192", ...args], env)).status).toBe("ok");
    const before = readFileSync(join(home, "worker.json"), "utf8");
    expect(JSON.parse(before)).toMatchObject({ port: 8192, imageDigest: `sha256:${"a".repeat(64)}` });
    expect(JSON.parse(before).runtimeId).toBeUndefined();
    expect(existsSync(join(home, "binding.json"))).toBe(false);
    expect(requests).toBe(0);
    expect((await runWorkerCli(["start", ...args], env)).code).toBe("worker_not_bound");
    writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    expect((await runWorkerCli(["bind", "--service", server.url.origin, ...args], env)).status).toBe("ok");
    expect(requests).toBe(1);
    expect(readFileSync(join(home, "worker.json"), "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(join(home, "binding.json"), "utf8"))).toEqual({ workerId: "remote", runtimeId: "runtime", controlToken: "t".repeat(43), serviceUrl: server.url.origin });
    expect((await runWorkerCli(["bind", "--service", server.url.origin, "--image", "other", ...args], env)).code).toBe("worker_local_option");
    expect((await runWorkerCli(["init", ...args], env)).code).toBe("configuration_exists");
  } finally { server.stop(true); rmSync(root, { recursive: true, force: true }); }
});

test("WorkerBindingConfig accepts non-loopback HTTP and HTTPS origins and rejects paths or other schemes", () => {
  const base = { workerId: "remote", runtimeId: "runtime", controlToken: "t".repeat(43) };
  expect(WorkerBindingConfig.safeParse({ ...base, serviceUrl: "http://10.37.108.127:8090" }).success).toBe(true);
  expect(WorkerBindingConfig.safeParse({ ...base, serviceUrl: "https://luna.example.com" }).success).toBe(true);
  expect(WorkerBindingConfig.safeParse({ ...base, serviceUrl: "http://10.37.108.127:8090/sub" }).success).toBe(false);
  expect(WorkerBindingConfig.safeParse({ ...base, serviceUrl: "ftp://10.37.108.127:8090" }).success).toBe(false);
});

test("readWorkerLocalConfig migrates legacy hosted and modelGatewayUrl keys out of worker.json and help omits --hosted", async () => {
  const root = mkdtempSync(join(tmpdir(), "luna-migrate-hosted-"));
  try {
    const file = join(root, "worker.json");
    writeFileSync(file, JSON.stringify({
      dataRoot: root,
      imageDigest: `sha256:${"a".repeat(64)}`,
      hosted: true,
      modelGatewayUrl: "http://10.37.108.127:8095",
      port: 8092,
    }), { mode: 0o600 });
    const parsed = readWorkerLocalConfig(file);
    expect(parsed.dataRoot).toBe(root);
    expect("hosted" in parsed).toBe(false);
    expect("modelGatewayUrl" in parsed).toBe(false);
    // Persisted file has the legacy keys removed so subsequent strict reads stay clean.
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect("hosted" in saved).toBe(false);
    expect("modelGatewayUrl" in saved).toBe(false);
    expect(saved.dataRoot).toBe(root);
    // CLI help no longer advertises --hosted.
    const help = await runWorkerCli(["--help"]);
    expect(help.status).toBe("ok");
    expect(help.output).not.toContain("--hosted");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
