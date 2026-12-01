import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";

/** Starts a fixture server with a private channel for requesting graceful shutdown on any platform. */
export function startFixtureConfigurationServer(
  entry: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  nodeArgs: readonly string[] = []
) {
  const source = `
const shutdown = new Promise((resolve) => process.once("message", resolve));
await import(${JSON.stringify(pathToFileURL(entry).href)});
if (await shutdown !== "shutdown") throw new Error("Unexpected fixture shutdown message.");
// Deliver the signal event locally so Windows can run the server's shutdown handler.
if (!process.emit("SIGTERM")) throw new Error("The fixture server has no shutdown handler.");
process.disconnect();
`;
  return spawn(process.execPath, [...nodeArgs, "--input-type=module", "--eval", source], {
    cwd,
    env,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true
  });
}

export async function requestFixtureConfigurationShutdown(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (!child.connected) throw new Error("The fixture server disconnected before shutdown.");
  await new Promise<void>((resolve, reject) => {
    child.send("shutdown", (error) => error ? reject(error) : resolve());
  });
}
