import { open } from "node:fs/promises";
import { constants as bufferConstants } from "node:buffer";

const READ_CHUNK_BYTES = 64 * 1024;

export type BoundedReadResult = {
  buffer: Buffer;
  truncated: boolean;
};

/** Reads a file prefix in bounded chunks and checks whether more bytes remain past that prefix. */
export async function readFilePrefix(
  absolutePath: string,
  maxBytes: number,
  maxBufferBytes = bufferConstants.MAX_LENGTH
): Promise<BoundedReadResult> {
  const handle = await open(absolutePath, "r");
  try {
    const requestedLimit = Math.max(0, Math.floor(maxBytes));
    const representationLimit = Math.min(
      bufferConstants.MAX_LENGTH,
      Math.max(0, Math.floor(maxBufferBytes))
    );
    const readLimit = Math.min(requestedLimit, representationLimit);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let reachedEnd = false;

    while (totalBytes < readLimit) {
      const chunkSize = Math.min(READ_CHUNK_BYTES, readLimit - totalBytes);
      const chunk = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(chunk, 0, chunkSize, totalBytes);
      if (bytesRead === 0) {
        reachedEnd = true;
        break;
      }
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }

    let truncated = false;
    if (!reachedEnd && totalBytes === readLimit) {
      const probe = Buffer.allocUnsafe(1);
      truncated = (await handle.read(probe, 0, 1, totalBytes)).bytesRead > 0;
    }

    return {
      buffer: Buffer.concat(chunks, totalBytes),
      truncated
    };
  } finally {
    await handle.close();
  }
}
