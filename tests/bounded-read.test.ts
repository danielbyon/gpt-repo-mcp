import { Buffer, constants as bufferConstants } from "node:buffer";
import type { FileHandle } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readFilePrefix } from "../src/services/bounded-read.js";

const openOverride = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: (...args: unknown[]) => openOverride(...args) };
});

describe("readFilePrefix", () => {
  let directory: string;
  let actualFs: typeof import("node:fs/promises");

  beforeEach(async () => {
    actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    openOverride.mockReset();
    openOverride.mockImplementation((...args: unknown[]) => actualFs.open(...args as [string, string]));
    directory = await actualFs.mkdtemp(join(tmpdir(), "bounded-read-"));
  });

  afterEach(async () => {
    await actualFs.rm(directory, { recursive: true, force: true });
  });

  test("distinguishes empty, exact-limit, and oversized files", async () => {
    const emptyPath = join(directory, "empty.txt");
    const exactPath = join(directory, "exact.txt");
    const oversizedPath = join(directory, "oversized.txt");
    await writeFile(emptyPath, "");
    await writeFile(exactPath, "four");
    await writeFile(oversizedPath, "five!");

    await expect(readFilePrefix(emptyPath, 4)).resolves.toMatchObject({ buffer: Buffer.alloc(0), truncated: false });
    await expect(readFilePrefix(exactPath, 4)).resolves.toMatchObject({ buffer: Buffer.from("four"), truncated: false });
    await expect(readFilePrefix(oversizedPath, 4)).resolves.toMatchObject({ buffer: Buffer.from("five"), truncated: true });
  });

  test("does not allocate from a large configured allowance when the file is small", async () => {
    const path = join(directory, "small.txt");
    await writeFile(path, "small fixture");

    await expect(readFilePrefix(path, bufferConstants.MAX_LENGTH)).resolves.toMatchObject({
      buffer: Buffer.from("small fixture"),
      truncated: false
    });
  });

  test("continues after short reads and observes a file that grows during the read", async () => {
    let contents = Buffer.from("ab");
    const handle = createHandle(async (buffer, offset, length, position) => {
      const bytesRead = Math.min(length, 2, contents.length - position);
      if (bytesRead > 0) contents.copy(buffer, offset, position, position + bytesRead);
      if (position === 0) contents = Buffer.from("abcde");
      return bytesRead;
    });
    openOverride.mockResolvedValue(handle);

    const result = await readFilePrefix("controlled-file", 4);

    expect(result).toEqual({ buffer: Buffer.from("abcd"), truncated: true });
    expect(handle.read).toHaveBeenCalledTimes(3);
    expect(handle.read.mock.calls.map((call) => call[3])).toEqual([0, 2, 4]);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  test("copies a positive short read into a right-sized backing buffer", async () => {
    const handle = createHandle((buffer, offset, _length, position) => {
      if (position > 0) return 0;
      buffer[offset] = 0x61;
      return 1;
    });
    openOverride.mockResolvedValue(handle);
    const originalConcat = Buffer.concat;
    let retainedBackingBytes: number[] = [];
    const concatSpy = vi.spyOn(Buffer, "concat").mockImplementation((chunks, totalLength) => {
      retainedBackingBytes = chunks.map((chunk) => chunk.buffer.byteLength);
      return originalConcat(chunks, totalLength);
    });

    try {
      const result = await readFilePrefix("controlled-file", 1_000_000);

      expect(result).toEqual({ buffer: Buffer.from("a"), truncated: false });
      expect(retainedBackingBytes).toEqual([1]);
      expect(handle.read).toHaveBeenCalledTimes(2);
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      concatSpy.mockRestore();
    }
  });

  test("treats a zero-byte read after short reads as EOF", async () => {
    const contents = Buffer.from("abc");
    const handle = createHandle(async (buffer, offset, length, position) => {
      const bytesRead = Math.min(length, 2, contents.length - position);
      if (bytesRead > 0) contents.copy(buffer, offset, position, position + bytesRead);
      return bytesRead;
    });
    openOverride.mockResolvedValue(handle);

    const result = await readFilePrefix("controlled-file", 10);

    expect(result).toEqual({ buffer: Buffer.from("abc"), truncated: false });
    expect(handle.read).toHaveBeenCalledTimes(3);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  test("closes the handle when a read fails", async () => {
    const failure = new Error("read failed");
    const handle = createHandle(async () => {
      throw failure;
    });
    openOverride.mockResolvedValue(handle);

    await expect(readFilePrefix("controlled-file", 10)).rejects.toBe(failure);
    expect(handle.close).toHaveBeenCalledOnce();
  });

});

function createHandle(
  read: (buffer: Buffer, offset: number, length: number, position: number) => Promise<number> | number
): FileHandle & { read: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  return {
    read: vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => ({
      bytesRead: await read(buffer, offset, length, position),
      buffer
    })),
    close: vi.fn(async () => undefined)
  } as unknown as FileHandle & { read: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
}
