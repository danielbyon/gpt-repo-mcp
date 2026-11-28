import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = join(repositoryRoot, "dist");
const testing = process.argv.includes("--test");

if (process.platform === "win32") {
  const script = join(repositoryRoot, "scripts", "build-windows-configuration-publisher.mjs");
  const result = spawnSync(process.execPath, [script, ...(testing ? ["--test"] : [])], {
    cwd: repositoryRoot,
    stdio: "inherit",
    windowsHide: true
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not build the Windows configuration publisher: ${result.error?.message ?? result.status}.`);
  }
} else {
  const compiler = process.platform === "darwin" ? "clang++" : "c++";
  const suffix = testing ? ".test" : "";
  const outputPath = testing
    ? join(repositoryRoot, "tests", ".native", `config-publisher-${process.platform}-${process.arch}${suffix}`)
    : join(outputDirectory, "configuration-publisher", `config-publisher-${process.platform}-${process.arch}${suffix}`);
  const sourcePath = join(repositoryRoot, "native", "configuration-publisher", "posix.cpp");
  const args = ["-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", sourcePath, "-o", outputPath];
  if (testing) args.push("-DGPT_REPO_CONFIG_PUBLISHER_TESTING=1");
  if (process.platform === "linux") args.push("-lacl");

  await mkdir(dirname(outputPath), { recursive: true });
  await rm(outputPath, { force: true });
  const result = spawnSync(compiler, args, { cwd: repositoryRoot, stdio: "inherit" });
  if (result.error || result.status !== 0) {
    const platformHint = process.platform === "linux" ? "Install the libacl development headers and library." : "";
    throw new Error(`Could not build the ${process.platform} configuration publisher (${result.error?.message ?? result.status}). ${platformHint}`.trim());
  }
}
