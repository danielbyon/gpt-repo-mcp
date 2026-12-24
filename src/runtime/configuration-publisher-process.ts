import { lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type PublisherHelperResult =
  | Readonly<{ outcome: "ready" }>
  | Readonly<{ outcome: "published" }>
  | Readonly<{ outcome: "published-cleanup-warning"; reason: string }>
  | Readonly<{ outcome: "not-published"; reason: string }>
  | Readonly<{ outcome: "indeterminate"; reason: string }>;

export type ConfigurationPublisherTestOptions = Readonly<{
  helperPath: string;
  fault?: string;
  timeoutMs?: number;
}>;

const OUTPUT_LIMIT_BYTES = 8_192;
const HELPER_TIMEOUT_MS = 60_000;
const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const packageDistDirectory = join(moduleDirectory, basename(moduleDirectory) === "dist"
  ? "configuration-publisher" : "../../dist/configuration-publisher");

export async function runPublisherHelper(
  configPath: string,
  input: Buffer | undefined,
  operation: "--validate" | "--publish",
  testHelper?: ConfigurationPublisherTestOptions
): Promise<PublisherHelperResult | undefined> {
  const helperPath = testHelper?.helperPath ?? getPackagedHelperPath();
  try {
    const helperInfo = await lstat(helperPath);
    if (!helperInfo.isFile() || helperInfo.isSymbolicLink()) {
      return { outcome: "not-published", reason: "The packaged native publisher is not a regular file." };
    }
  } catch (error) {
    return {
      outcome: "not-published",
      reason: `The packaged native publisher is unavailable: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  return await new Promise<PublisherHelperResult | undefined>((resolve) => {
    let childStarted = false;
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputOverflow = false;
    let stdinError: Error | undefined;
    const child = spawn(helperPath, [operation, configPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(testHelper?.fault ? { env: { ...process.env, GPT_REPO_CONFIG_PUBLISHER_TEST_FAULT: testHelper.fault } } : {})
    });
    function finish(value: PublisherHelperResult | undefined) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    }

    function failForOutputOverflow() {
      if (settled || outputOverflow) return;
      outputOverflow = true;
      child.kill("SIGKILL");
      finish(childStarted && operation === "--publish"
        ? { outcome: "indeterminate", reason: "The native publisher exceeded its output limit; persistence is indeterminate." }
        : { outcome: "not-published", reason: "The native publisher exceeded its output limit before validating the path." });
    }

    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      finish(childStarted && operation === "--publish"
        ? { outcome: "indeterminate", reason: "The native publisher exceeded its time limit; persistence is indeterminate." }
        : { outcome: "not-published", reason: "The native publisher exceeded its time limit before validating the path." });
    }, testHelper?.timeoutMs ?? HELPER_TIMEOUT_MS);

    child.once("spawn", () => { childStarted = true; });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled || outputOverflow) return;
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes > OUTPUT_LIMIT_BYTES) {
        failForOutputOverflow();
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (settled || outputOverflow) return;
      stderrBytes += Buffer.byteLength(chunk, "utf8");
      if (stderrBytes > OUTPUT_LIMIT_BYTES) {
        failForOutputOverflow();
        return;
      }
      stderr += chunk;
    });
    // Path rejection can close stdin before the request is consumed; the close handler still classifies the result.
    child.stdin.on("error", (error: Error) => { stdinError = error; });
    child.once("error", (error) => {
      finish(childStarted && operation === "--publish"
        ? { outcome: "indeterminate", reason: `The native publisher stopped after launch: ${error.message}` }
        : { outcome: "not-published", reason: `The native publisher could not start: ${error.message}` });
    });
    child.once("close", (code, signal) => {
      if (settled || timedOut) return;
      const helperError = [stderr.trim(), stdinError?.message].filter(Boolean).join(": ");
      const parsed = parseHelperOutput(stdout, code);
      if (parsed) {
        finish(parsed);
      } else if (operation === "--publish" && childStarted) {
        finish({
          outcome: "indeterminate",
          reason: `The native publisher exited without a verifiable result${signal ? ` (signal ${signal})` : code === null ? "" : ` (exit ${code})`}${helperError ? `: ${helperError}` : "."}`
        });
      } else {
        finish({ outcome: "not-published", reason: `The native publisher did not validate the path${helperError ? `: ${helperError}` : "."}` });
      }
    });

    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

function parseHelperOutput(output: string, exitCode?: number | null): PublisherHelperResult | undefined {
  // Session replies have no process exit status. One-shot helpers must match it.
  const matches = (code: number) => exitCode === undefined || exitCode === code;
  const trimmed = output.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > OUTPUT_LIMIT_BYTES || trimmed.includes("\n")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (!value || typeof value !== "object" || !("outcome" in value)) return undefined;
    const outcome = (value as { outcome?: unknown }).outcome;
    const reason = (value as { reason?: unknown }).reason;
    if (outcome === "ready" && matches(0)) return { outcome: "ready" };
    if (outcome === "published" && matches(0)) return { outcome: "published" };
    if (outcome === "published-cleanup-warning" && matches(0) && typeof reason === "string") {
      return { outcome, reason };
    }
    if (outcome === "not-published" && matches(2) && typeof reason === "string") return { outcome, reason };
    if (outcome === "indeterminate" && matches(3) && typeof reason === "string") return { outcome, reason };
    return undefined;
  } catch {
    return undefined;
  }
}

function getPackagedHelperPath(): string {
  const extension = process.platform === "win32" ? ".exe" : "";
  return join(packageDistDirectory, `config-publisher-${process.platform}-${process.arch}${extension}`);
}

export type RegistryOwner = Readonly<{
  available: () => boolean;
  publish: (bytes: Buffer) => Promise<Exclude<PublisherHelperResult, { outcome: "ready" }>>;
  close: () => Promise<boolean>;
}>;

/**
 * The publisher holds the sibling lock for its entire lifetime. Only one FIFO
 * operation may use the pipe at a time. Losing the pipe forfeits ownership.
 */
export async function acquireRegistryOwner(configPath: string, mode: "server" | "offline"): Promise<RegistryOwner | undefined> {
  const helper = getPackagedHelperPath();
  if (!(await lstat(helper)).isFile()) throw new Error("Invalid native configuration publisher.");
  const child = spawn(helper, [mode === "server" ? "--own" : "--offline", configPath], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let closed = false;
  let pending: ((line: string | undefined) => void) | undefined;
  let output = "";
  let closePromise: Promise<boolean> | undefined;
  const stopped = new Promise<void>((resolve) => child.once("close", () => {
    closed = true;
    pending?.(undefined);
    resolve();
  }));
  function abort() {
    closed = true;
    forceStop();
    pending?.(undefined);
  }
  function forceStop() {
    try {
      child.kill("SIGKILL");
    } catch {
      // The bounded close wait below still records an unconfirmed exit.
    }
  }
  function stop(): Promise<boolean> {
    if (closePromise) return closePromise;
    closed = true;
    try {
      child.stdin.end();
    } catch {
      forceStop();
    }
    closePromise = (async () => {
      if (await waitForClose(stopped, 2_000)) return true;
      forceStop();
      if (await waitForClose(stopped, 2_000)) return true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
      return false;
    })();
    return closePromise;
  }
  child.once("error", abort);
  child.stdin.on("error", abort);
  child.stdout.on("error", abort);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
    if (!pending || Buffer.byteLength(output) > OUTPUT_LIMIT_BYTES) return abort();
    if (output.endsWith("\n")) {
      const line = output.trim();
      output = "";
      pending(line);
    }
  });
  function response(bytes?: Buffer): Promise<string | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(abort, HELPER_TIMEOUT_MS);
      pending = (line) => {
        clearTimeout(timer);
        pending = undefined;
        resolve(line);
      };
      if (bytes) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(bytes.length);
        child.stdin.write(length);
        child.stdin.write(bytes);
      }
    });
  }
  async function close() {
    return await stop();
  }
  const ready = await response();
  if (ready !== '{"outcome":"ready"}') {
    await close();
    if (ready === '{"outcome":"busy"}') return undefined;
    throw new Error("Cannot establish exclusive registry ownership.");
  }
  return {
    available: () => !closed,
    close,
    async publish(bytes) {
      if (closed || pending || !bytes.length || bytes.length > 0xffffffff) {
        throw new Error("Registry owner is unavailable.");
      }
      const line = await response(bytes);
      const result = line ? parseHelperOutput(line) : undefined;
      if (result && result.outcome !== "ready") return result;
      abort();
      return { outcome: "indeterminate", reason: "The publisher did not confirm the replacement." };
    }
  };
}

function waitForClose(stopped: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(ended: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ended);
    }
    void stopped.then(() => finish(true));
  });
}
