import type { ServerResponse } from "node:http";
import type { EngramAccessHttpServerOptions } from "./access-http-types.js";
import { EngramAccessForbiddenError } from "./access-errors.js";
import { pauseQmdWriters, qmdWriterStatus, resumeQmdWriters } from "./qmd-writer-control.js";
import { chatUsageSnapshot } from "./local-llm-usage.js";
import type { PluginConfig } from "./types.js";

function qmdWriterAdminAction(method: string | undefined, pathname: string): typeof qmdWriterStatus | undefined {
  if (method === "GET" && pathname === "/engram/v1/admin/qmd-writers") return qmdWriterStatus;
  if (method === "POST") {
    if (pathname === "/engram/v1/admin/qmd-writers/pause") return pauseQmdWriters;
    if (pathname === "/engram/v1/admin/qmd-writers/resume") return resumeQmdWriters;
  }
  return undefined;
}

type MaintenanceResponse = ReturnType<typeof qmdWriterStatus | typeof chatUsageSnapshot> | { ready: boolean; pid: number } | { code: string };

export async function handleMaintenanceAdmin(
  method: string | undefined, pathname: string, res: ServerResponse,
  isPrimary: () => boolean, respond: (code: number, body: MaintenanceResponse) => void,
  maintenance: EngramAccessHttpServerOptions["extractionMaintenance"], signal: AbortSignal,
  config?: PluginConfig,
): Promise<boolean> {
  const writerAction = qmdWriterAdminAction(method, pathname);
  const prepare = method === "POST" && pathname === "/engram/v1/admin/extraction/prepare-stop";
  const check = method === "GET" && pathname === "/engram/v1/admin/extraction/stop-ready";
  const resume = method === "POST" && pathname === "/engram/v1/admin/extraction/resume";
  const usage = method === "GET" && pathname === "/engram/v1/admin/llm-usage";
  if (!writerAction && !prepare && !check && !resume && !usage) return false;
  // Unrestricted connector credentials are not the configured primary bearer.
  if (!isPrimary()) throw new EngramAccessForbiddenError("Maintenance requires the primary operator token");
  res.setHeader("cache-control", "no-store");
  if (usage) {
    if (config) respond(200, chatUsageSnapshot(config));
    else respond(503, { code: "usage_unavailable" });
    return true;
  }
  if (writerAction) {
    respond(200, writerAction());
    return true;
  }
  const scheduler = maintenance?.();
  if (!scheduler) {
    respond(503, { code: "extraction_control_unavailable" });
  } else if (resume) {
    scheduler.resumeAfterMaintenance();
    respond(200, { ready: false, pid: process.pid });
  } else if (prepare) {
    const cancel = await scheduler.prepareStop(AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
    if (cancel) {
      // A pipelined response may still be waiting for its socket when the client leaves.
      const socket = res.req.socket;
      if (signal.aborted || res.destroyed || socket.destroyed) {
        cancel();
        return true;
      }
      socket.once("close", cancel);
      res.once("finish", () => socket.off("close", cancel));
    }
    respond(cancel ? 200 : 409, { ready: !!cancel, pid: process.pid });
  } else {
    const ready = await scheduler.readyToStop();
    respond(ready ? 200 : 409, { ready, pid: process.pid });
  }
  return true;
}
