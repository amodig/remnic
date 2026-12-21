import type { ServerResponse } from "node:http";
import { EngramAccessForbiddenError } from "./access-errors.js";
import { pauseQmdWriters, qmdWriterStatus, resumeQmdWriters } from "./qmd-writer-control.js";

function qmdWriterAdminAction(method: string | undefined, pathname: string): typeof qmdWriterStatus | undefined {
  if (method === "GET" && pathname === "/engram/v1/admin/qmd-writers") return qmdWriterStatus;
  if (method === "POST") {
    if (pathname === "/engram/v1/admin/qmd-writers/pause") return pauseQmdWriters;
    if (pathname === "/engram/v1/admin/qmd-writers/resume") return resumeQmdWriters;
  }
  return undefined;
}

export function handleQmdWriterAdmin(
  method: string | undefined, pathname: string, res: ServerResponse,
  isPrimary: () => boolean, respond: (status: ReturnType<typeof qmdWriterStatus>) => void,
): boolean {
  const action = qmdWriterAdminAction(method, pathname);
  if (!action) return false;
  // Unrestricted connector credentials are not the configured primary bearer.
  if (!isPrimary()) throw new EngramAccessForbiddenError("QMD writer control requires the primary operator token");
  res.setHeader("cache-control", "no-store");
  respond(action());
  return true;
}
