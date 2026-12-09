import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

type PathFunctions = Pick<typeof import("node:path"), "isAbsolute" | "relative" | "resolve" | "sep">;

const nativePathFunctions: PathFunctions = { isAbsolute, relative, resolve, sep };

/** Checks whether resolving a target keeps it at the root or beneath it. */
export function isPathWithinRoot(
  rootPath: string,
  targetPath: string,
  pathFunctions: PathFunctions = nativePathFunctions
): boolean {
  const rel = pathFunctions.relative(pathFunctions.resolve(rootPath), pathFunctions.resolve(targetPath));
  return !pathFunctions.isAbsolute(rel)
    && (rel === "" || (!rel.startsWith("..") && !rel.includes(`..${pathFunctions.sep}`)));
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
}

export async function atomicWriteFile(path: string, content: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await writeFile(tempPath, content);
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeExclusiveJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

export function isNotFoundError(error: unknown): boolean {
  return hasFsErrorCode(error, "ENOENT");
}

export function isAlreadyExistsError(error: unknown): boolean {
  return hasFsErrorCode(error, "EEXIST");
}

function hasFsErrorCode(error: unknown, code: string): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && (error as { code?: unknown }).code === code
  );
}
