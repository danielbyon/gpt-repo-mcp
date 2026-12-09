import { writeSync } from "node:fs";

// Write through the worker's stderr pipe before awaiting each operation.
// Vitest can report a timeout while the awaited operation is still pending.
const origin = process.hrtime.bigint();
let nextOperation = 0;

export function traceRoutingPhase<T>(phase: string, run: () => Promise<T>): Promise<T>;
export function traceRoutingPhase<T>(phase: string, run: () => T): T;
export function traceRoutingPhase<T>(phase: string, run: () => T | Promise<T>): T | Promise<T> {
  const id = ++nextOperation;
  const start = process.hrtime.bigint();

  function log(event: "start" | "complete" | "error", error?: unknown): void {
    const now = process.hrtime.bigint();
    const errno = (error as NodeJS.ErrnoException | undefined)?.code;
    writeSync(2, `[routing-phase] ${JSON.stringify({
      worker: process.pid,
      id,
      phase,
      event,
      atMs: Number(now - origin) / 1e6,
      elapsedMs: Number(now - start) / 1e6,
      ...(typeof errno === "string" && /^[A-Z0-9_]+$/.test(errno) ? { code: errno } : {})
    })}\n`);
  }

  log("start");
  try {
    const result = run();
    if (result instanceof Promise) {
      return result.then(
        (value) => { log("complete"); return value; },
        (error: unknown) => { log("error", error); throw error; }
      );
    }
    log("complete");
    return result;
  } catch (error) {
    log("error", error);
    throw error;
  }
}
