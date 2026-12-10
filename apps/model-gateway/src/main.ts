#!/usr/bin/env bun
import { join } from "node:path";
import { openExecutionDatabase } from "@luna/execution-store";
import { DEFAULT_GATEWAY_ADMIN_PORT, DEFAULT_GATEWAY_MODEL_PORT, ensureAdminToken, gatewayHome } from "./config";
import { ModelGatewayManager } from "./manager";
import { startGateway } from "./server";

const usage = "luna-model-gateway start [--home <dir>] [--model-host 0.0.0.0] [--model-port 8095] [--admin-port 8096]";

function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** Runs in the foreground; a service manager restarts it. Service updates do not restart it. */
export async function runGateway(argv: string[]): Promise<void> {
  if (argv[0] !== "start") { console.log(usage); if (argv[0] && argv[0] !== "--help") process.exit(1); return; }
  const home = gatewayHome(process.env, option(argv, "--home"));
  const token = ensureAdminToken(home);
  const manager = new ModelGatewayManager(openExecutionDatabase(join(home, "gateway.sqlite")), home);
  manager.startReaper();
  const modelPort = Number(option(argv, "--model-port") ?? process.env.LUNA_MODEL_GATEWAY_PORT ?? DEFAULT_GATEWAY_MODEL_PORT);
  const adminPort = Number(option(argv, "--admin-port") ?? process.env.LUNA_MODEL_GATEWAY_ADMIN_PORT ?? DEFAULT_GATEWAY_ADMIN_PORT);
  const modelHost = option(argv, "--model-host") ?? process.env.LUNA_MODEL_GATEWAY_HOST ?? "0.0.0.0";
  const listeners = startGateway(manager, token, { modelHost, modelPort, adminPort });
  console.log(JSON.stringify({ level: "info", msg: "model gateway listening", home, model: `${modelHost}:${listeners.model.port}`, admin: `127.0.0.1:${listeners.admin.port}` }));
  const stop = async () => { listeners.model.stop(true); listeners.admin.stop(true); await manager.close(); process.exit(0); };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

if (import.meta.main) await runGateway(process.argv.slice(2));
