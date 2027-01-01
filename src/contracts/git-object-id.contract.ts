import { z } from "zod";

export const GitObjectIdSchema = z.string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/)
  .describe("Lowercase Git object ID with exactly 40 or 64 hexadecimal characters.");
