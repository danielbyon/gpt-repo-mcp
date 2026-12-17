/** Result of validating the first-party skill package against the shipped contract. */
export type SkillConsistencyFailure = string;

/**
 * Validates skill structure, reference resolution, MCP tool names, CLI
 * references, manifest version parity, catalog pins, and package inventory.
 * Returns the list of failures; an empty list means the check passed.
 */
export function checkSkillConsistency(root: string): SkillConsistencyFailure[];
