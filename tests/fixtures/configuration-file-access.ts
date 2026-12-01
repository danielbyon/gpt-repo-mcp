import { execFile } from "node:child_process";
import { chmod, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Denies reads on a fixture-owned file and returns a function that restores its access. */
export async function denyConfigRead(configPath: string, sandbox: string): Promise<() => Promise<void>> {
  if (process.platform === "win32") {
    const aclBackup = join(sandbox, "config-acl.txt");
    const { stdout } = await exec("whoami.exe", [], { cwd: sandbox, encoding: "utf8" });
    await exec("icacls.exe", [basename(configPath), "/save", aclBackup], { cwd: sandbox });
    const restore = async () => {
      await exec("icacls.exe", [sandbox, "/restore", aclBackup], { cwd: sandbox });
    };
    try {
      await exec("icacls.exe", [configPath, "/deny", `${stdout.trim()}:(RD)`], { cwd: sandbox });
    } catch (error) {
      await restore();
      throw error;
    }
    return restore;
  }

  const { mode } = await stat(configPath);
  await chmod(configPath, 0o000);
  return () => chmod(configPath, mode & 0o777);
}
