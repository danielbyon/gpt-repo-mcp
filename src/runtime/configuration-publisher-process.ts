import { lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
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
const packageDistDirectory = join(dirname(fileURLToPath(import.meta.url)), "../../dist/configuration-publisher");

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

function parseHelperOutput(output: string, exitCode: number | null): PublisherHelperResult | undefined {
  const trimmed = output.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > OUTPUT_LIMIT_BYTES || trimmed.includes("\n")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (!value || typeof value !== "object" || !("outcome" in value)) return undefined;
    const outcome = (value as { outcome?: unknown }).outcome;
    const reason = (value as { reason?: unknown }).reason;
    if (outcome === "ready" && exitCode === 0) return { outcome: "ready" };
    if (outcome === "published" && exitCode === 0) return { outcome: "published" };
    if (outcome === "published-cleanup-warning" && exitCode === 0 && typeof reason === "string") {
      return { outcome, reason };
    }
    if (outcome === "not-published" && exitCode === 2 && typeof reason === "string") return { outcome, reason };
    if (outcome === "indeterminate" && exitCode === 3 && typeof reason === "string") return { outcome, reason };
    return undefined;
  } catch {
    return undefined;
  }
}

function getPackagedHelperPath(): string {
  const extension = process.platform === "win32" ? ".exe" : "";
  return join(packageDistDirectory, `config-publisher-${process.platform}-${process.arch}${extension}`);
}
