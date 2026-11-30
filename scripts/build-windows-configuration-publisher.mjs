import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const testBuild = process.argv.includes("--test");
  const outputDirectory = testBuild
    ? join(root, "tests", ".native")
    : join(root, "dist", "configuration-publisher");
  const arch = process.arch;
  const architectureDefine = {
    x64: "/DCONFIG_PUBLISHER_EXPECT_X64=1",
    arm64: "/DCONFIG_PUBLISHER_EXPECT_ARM64=1",
    ia32: "/DCONFIG_PUBLISHER_EXPECT_X86=1"
  }[arch];
  if (!architectureDefine) throw new Error(`Unsupported Windows architecture: ${arch}`);

  const base = `config-publisher-win32-${arch}${testBuild ? ".test" : ""}`;
  const exe = join(outputDirectory, `${base}.exe`);
  const obj = join(outputDirectory, `${base}.obj`);
  const args = [
    "/nologo", "/std:c++17", "/EHsc", "/W4", "/WX", "/O2", "/MT",
    "/DUNICODE", "/D_UNICODE", "/DWIN32_LEAN_AND_MEAN", "/D_WIN32_WINNT=0x0A00",
    architectureDefine,
    ...(testBuild ? ["/DGPT_REPO_CONFIG_PUBLISHER_TESTING=1"] : []),
    `/Fo${obj}`, `/Fe${exe}`,
    join(root, "native", "windows", "config-publisher.cpp"),
    "/link", "Kernel32.lib", "Advapi32.lib", "Rpcrt4.lib", "Bcrypt.lib"
  ];

  await mkdir(outputDirectory, { recursive: true });
  await Promise.all([rm(exe, { force: true }), rm(obj, { force: true })]);
  const result = spawnSync("cl.exe", args, { cwd: root, stdio: "inherit", windowsHide: true });
  await rm(obj, { force: true });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? `compiler exited with status ${result.status}`;
    throw new Error(`Could not build Windows config publisher (${reason}). Run from an MSVC developer shell for ${arch}.`);
  }
}
