// Source checkouts only: Node workers don't inherit the caller's TypeScript loader.
import { tsImport } from "tsx/esm/api";
await tsImport("./temporal-index-worker.ts", import.meta.url);
