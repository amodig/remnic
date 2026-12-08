import { pauseQmdWriters, qmdWriterStatus, resumeQmdWriters } from "./qmd-writer-control.js";

export function qmdWriterAdminAction(method: string | undefined, pathname: string): typeof qmdWriterStatus | undefined {
  if (method === "GET" && pathname === "/engram/v1/admin/qmd-writers") return qmdWriterStatus;
  if (method === "POST") {
    if (pathname === "/engram/v1/admin/qmd-writers/pause") return pauseQmdWriters;
    if (pathname === "/engram/v1/admin/qmd-writers/resume") return resumeQmdWriters;
  }
  return undefined;
}
