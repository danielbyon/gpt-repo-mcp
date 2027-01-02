import expectedToolSurface from "./fixtures/tool-surface.json" with { type: "json" };
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { AgentRunsInputSchema, AgentRunsResultSchema } from "../src/contracts/agent-runs.contract.js";
import { AgentReplyInputSchema, AgentReplyResultSchema } from "../src/contracts/agent-reply.contract.js";
import {
  WriteChangesInputSchema,
  WriteChangesResultSchema,
  WriteFileInputSchema,
  WriteFileResultSchema
} from "../src/contracts/write.contract.js";
import {
  GitCommitInputSchema,
  GitCommitResultSchema,
  GitRecoverInputSchema,
  GitRecoverResultSchema,
  GitRestorePathsInputSchema,
  GitRestorePathsResultSchema,
  GitStageCommitInputSchema,
  GitStageCommitResultSchema,
  GitStageInputSchema,
  GitStageResultSchema,
  GitUnstageInputSchema,
  GitUnstageResultSchema
} from "../src/contracts/git-operations.contract.js";
import { CleanupPathsInputSchema, CleanupPathsResultSchema } from "../src/contracts/cleanup.contract.js";
import { CodexReviewInputSchema, CodexReviewResultSchema } from "../src/contracts/codex-task.contract.js";
import { CodexReviewWriteInputSchema, CodexReviewWriteResultSchema } from "../src/contracts/codex-review-attestation.contract.js";
import {
  DelegationPreparedResultV3Schema,
  DelegationTaskV3ToolInputSchema,
  DelegationTaskV3WriteToolInputSchema,
  DelegationWriteResultV3Schema
} from "../src/contracts/delegation-v3.contract.js";
import { DecisionLogInputSchema, DecisionLogResultSchema } from "../src/contracts/decision.contract.js";
import { GitReviewResultSchema } from "../src/contracts/git-review.contract.js";
import { GitStatusResultSchema } from "../src/contracts/git.contract.js";
import { GitObjectIdSchema } from "../src/contracts/git-object-id.contract.js";
import { HandoffInputSchema, HandoffResultSchema } from "../src/contracts/handoff.contract.js";
import { LastWriteInputSchema, LastWriteResultSchema, OperationReceiptSchema } from "../src/contracts/operation-receipt.contract.js";
import { OperationLedgerInputSchema, OperationLedgerResultSchema } from "../src/contracts/operation-ledger.contract.js";
import { PolicyExplainInputSchema, PolicyExplainResultSchema } from "../src/contracts/policy.contract.js";
import { ContextMapInputSchema, ContextMapResultSchema } from "../src/contracts/context-map.contract.js";
import { SymbolContextInputSchema, SymbolContextResultSchema } from "../src/contracts/symbol-context.contract.js";
import { FailureDiagnoseInputSchema, FailureDiagnoseResultSchema } from "../src/contracts/failure-diagnose.contract.js";
import { SemanticReviewInputSchema, SemanticReviewResultSchema } from "../src/contracts/semantic-review.contract.js";
import { ShipReviewInputSchema, ShipReviewResultSchema, ShipReviewToolInputSchema } from "../src/contracts/ship-review.contract.js";
import { PatchsetApplyInputSchema, PatchsetApplyResultSchema, PatchsetPrepareInputSchema, PatchsetPrepareResultSchema, PatchsetReviewInputSchema, PatchsetReviewResultSchema, PatchsetRollbackInputSchema, PatchsetRollbackResultSchema } from "../src/contracts/patchset.contract.js";
import { ValidateInputSchema, ValidateResultSchema } from "../src/contracts/validation.contract.js";
import { CurrentWorkSessionInputSchema, CurrentWorkSessionResultSchema, StartWorkSessionInputSchema, StartWorkSessionResultSchema, UpdateWorkSessionInputSchema, UpdateWorkSessionResultSchema } from "../src/contracts/work-session.contract.js";
import { RepoReaderConfigSchema } from "../src/config/schema.js";
import { nonDestructiveMutationAnnotations, readOnlyAnnotations, safeMutationAnnotations, writeAnnotations } from "../src/tools/annotations.js";
import { toolCatalog } from "../src/tools/catalog.js";
import { CANONICAL_TOOL_ORDER, toolRegistry, toolsForPackage } from "../src/tools/registry.js";
import * as handlerExports from "../src/tools/handlers.js";
import type { ToolDefinition } from "../src/tools/catalog.js";
import type { ToolName } from "../src/tools/contracts.js";
import { toolContracts } from "../src/tools/contracts.js";
import { MUTATING_TOOL_NAMES, isMutatingToolName } from "../src/tools/mutating-tools.js";
import { createAuditEvent } from "../src/runtime/telemetry.js";

function expectFieldDescriptions(fields: Array<[string, { description?: string }]>): void {
  for (const [field, schema] of fields) {
    expect(schema.description, `${field} should have a field description`).toBeTypeOf("string");
    expect(schema.description?.length, `${field} should have a non-empty field description`).toBeGreaterThan(10);
  }
}

function schemaDescription(schema: unknown): string | undefined {
  return (schema as { description?: string }).description;
}

describe("Git object ID schemas", () => {
  test("accepts only full lowercase Git object IDs and keeps content digests at SHA-256 width", () => {
    const validIds = ["a".repeat(40), "b".repeat(64)];
    const invalidIds = [
      "a".repeat(39),
      "a".repeat(41),
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(40),
      "B".repeat(64),
      "a".repeat(40) + "\n",
      "b".repeat(64) + "\r\n",
      "c".repeat(40) + "\u2028",
      "d".repeat(64) + "\u2029"
    ];
    const gitObjectIdSchemas = [
      GitObjectIdSchema,
      GitStageInputSchema.shape.expected_head_sha,
      GitUnstageInputSchema.shape.expected_head_sha,
      GitRestorePathsInputSchema.shape.expected_head_sha,
      GitCommitInputSchema.shape.expected_head_sha,
      GitStageCommitInputSchema.shape.expected_head_sha,
      GitRecoverInputSchema.shape.expected_head_sha,
      WriteFileInputSchema.shape.expected_head_sha,
      WriteChangesInputSchema.shape.expected_head_sha,
      GitStageResultSchema.shape.head_sha,
      GitUnstageResultSchema.shape.head_sha,
      GitRestorePathsResultSchema.shape.head_sha,
      GitCommitResultSchema.shape.head_before,
      GitCommitResultSchema.shape.head_after,
      GitCommitResultSchema.shape.commit_sha,
      GitStageCommitResultSchema.shape.head_before,
      GitStageCommitResultSchema.shape.head_after,
      GitStageCommitResultSchema.shape.commit_sha,
      GitRecoverResultSchema.shape.head_sha,
      GitStatusResultSchema.shape.head_sha,
      OperationReceiptSchema.shape.head_sha_before,
      OperationReceiptSchema.shape.head_sha_after,
      OperationReceiptSchema.shape.commit_sha,
      GitReviewResultSchema.shape.head_sha,
      HandoffResultSchema.shape.head_sha
    ];

    for (const schema of gitObjectIdSchemas) {
      for (const objectId of validIds) expect(schema.safeParse(objectId).success).toBe(true);
      for (const objectId of invalidIds) expect(schema.safeParse(objectId).success).toBe(false);
    }

    expect(WriteFileInputSchema.shape.expected_old_sha256.safeParse("c".repeat(64)).success).toBe(true);
    expect(WriteFileInputSchema.shape.expected_old_sha256.safeParse("c".repeat(40)).success).toBe(false);
  });
});

describe("tool catalog contracts", () => {
  test("all tools have required metadata and appropriate annotations", () => {
    expect(toolCatalog.map((tool) => tool.name)).toEqual([
      "repo_list_roots",
      "repo_policy_explain",
      "repo_last_write",
      "repo_operation_ledger",
      "repo_tree",
      "repo_search",
      "repo_fetch_file",
      "repo_read_many",
      "repo_context_map",
      "repo_symbol_context",
      "repo_code_index",
      "repo_failure_diagnose",
      "repo_semantic_review",
      "repo_ship_review",
      "repo_git_status",
      "repo_git_diff",
      "repo_git_review",
      "repo_git_restore_paths",
      "repo_write_stage",
      "repo_write_unstage",
      "repo_write_commit",
      "repo_write_stage_commit",
      "repo_write_recover",
      "repo_cleanup_paths",
      "repo_project_brief",
      "repo_task_inventory",
      "repo_decision_memory",
      "repo_change_plan",
      "repo_prepare_codex_task",
      "repo_write_codex_task",
      "repo_agent_runs",
      "repo_write_agent_reply",
      "repo_codex_review",
      "repo_write_codex_review",
      "repo_write_integration_review",
      "repo_prepare_patchset",
      "repo_apply_patchset",
      "repo_review_patchset",
      "repo_rollback_patchset",
      "repo_validate",
      "repo_start_work_session",
      "repo_update_work_session",
      "repo_current_work_session",
      "repo_write_file",
      "repo_write_changes",
      "repo_write_handoff"
    ]);

    for (const tool of toolCatalog) {
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.startsWith("Use this when")).toBe(true);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
      if (isMutatingToolName(tool.name)) {
        expect(tool.annotations).toEqual(
          tool.name === "repo_code_index"
            ? safeMutationAnnotations
            : tool.name === "repo_prepare_patchset"
              ? nonDestructiveMutationAnnotations
              : writeAnnotations
        );
      } else {
        expect(tool.annotations).toEqual(readOnlyAnnotations);
      }
      expect(tool.handler).toBeTypeOf("function");
    }
  });

  test("connector metadata stays materially smaller and contrastive", () => {
    const sourceByteLength = (path: string): number =>
      Buffer.byteLength(readFileSync(path, "utf8").replace(/\r\n/g, "\n"), "utf8");
    const instructionSourceBytes = sourceByteLength("src/instructions.ts");
    const descriptionSourceBytes = sourceByteLength("src/tools/descriptions.ts");
    const descriptionPayloadBytes = Buffer.byteLength(toolCatalog.map((tool) => tool.description).join(" "), "utf8");

    expect(instructionSourceBytes).toBeLessThan(6_000);
    expect(descriptionSourceBytes).toBeLessThan(8_500);
    expect(descriptionPayloadBytes).toBeLessThan(7_500);
    expect(instructionSourceBytes).toBeLessThan(Math.floor(15_644 * 0.4));
    expect(descriptionSourceBytes).toBeLessThan(Math.floor(16_819 * 0.5));

    const description = (name: string) => toolCatalog.find((tool) => tool.name === name)?.description ?? "";
    expect(description("repo_context_map")).toContain("file-level impact");
    expect(description("repo_context_map")).toContain("repo_symbol_context");
    expect(description("repo_symbol_context")).toContain("symbol-level evidence");
    expect(description("repo_git_diff")).toContain("raw Git diff");
    expect(description("repo_git_review")).toContain("planning commit and recovery");
    expect(description("repo_ship_review")).toContain("combined final readiness");
    expect(description("repo_write_stage")).toContain("separately");
    expect(description("repo_write_stage_commit")).toContain("canonical stage-and-commit payload");
    expect(description("repo_prepare_codex_task")).toContain("previewing");
    expect(description("repo_write_codex_task")).toContain("durable Codex");
  });

  test("mutating tools use central contracts and annotations", () => {
    expect(MUTATING_TOOL_NAMES).toEqual([
      "repo_code_index",
      "repo_git_restore_paths",
      "repo_write_stage",
      "repo_write_unstage",
      "repo_write_commit",
      "repo_write_stage_commit",
      "repo_write_recover",
      "repo_cleanup_paths",
      "repo_write_codex_task",
      "repo_write_agent_reply",
      "repo_write_codex_review",
      "repo_write_integration_review",
      "repo_prepare_patchset",
      "repo_apply_patchset",
      "repo_rollback_patchset",
      "repo_validate",
      "repo_start_work_session",
      "repo_update_work_session",
      "repo_write_file",
      "repo_write_changes",
      "repo_write_handoff"
    ]);
    expect(MUTATING_TOOL_NAMES).toEqual(toolCatalog
      .filter((tool) => tool.annotations.readOnlyHint === false)
      .map((tool) => tool.name));
    const writeFile = toolCatalog.find((tool) => tool.name === "repo_write_file");
    const policyExplain = toolCatalog.find((tool) => tool.name === "repo_policy_explain");
    const prepareCodexTask = toolCatalog.find((tool) => tool.name === "repo_prepare_codex_task");
    const writeCodexTask = toolCatalog.find((tool) => tool.name === "repo_write_codex_task");
    const agentRuns = toolCatalog.find((tool) => tool.name === "repo_agent_runs");
    const writeAgentReply = toolCatalog.find((tool) => tool.name === "repo_write_agent_reply");
    const codexReview = toolCatalog.find((tool) => tool.name === "repo_codex_review");
    const writeCodexReview = toolCatalog.find((tool) => tool.name === "repo_write_codex_review");
    const writeChanges = toolCatalog.find((tool) => tool.name === "repo_write_changes");
    const writeHandoff = toolCatalog.find((tool) => tool.name === "repo_write_handoff");
    const stageCommit = toolCatalog.find((tool) => tool.name === "repo_write_stage_commit");
    const recover = toolCatalog.find((tool) => tool.name === "repo_write_recover");
    const validate = toolCatalog.find((tool) => tool.name === "repo_validate");
    const startWorkSession = toolCatalog.find((tool) => tool.name === "repo_start_work_session");
    const updateWorkSession = toolCatalog.find((tool) => tool.name === "repo_update_work_session");
    const currentWorkSession = toolCatalog.find((tool) => tool.name === "repo_current_work_session");
    const lastWrite = toolCatalog.find((tool) => tool.name === "repo_last_write");
    const decisionMemory = toolCatalog.find((tool) => tool.name === "repo_decision_memory");
    const contextMap = toolCatalog.find((tool) => tool.name === "repo_context_map");
    const symbolContext = toolCatalog.find((tool) => tool.name === "repo_symbol_context");
    const failureDiagnose = toolCatalog.find((tool) => tool.name === "repo_failure_diagnose");
    const semanticReview = toolCatalog.find((tool) => tool.name === "repo_semantic_review");
    const shipReview = toolCatalog.find((tool) => tool.name === "repo_ship_review");

    expect(policyExplain).toBeDefined();
    expect(policyExplain?.inputSchema).toBe(PolicyExplainInputSchema);
    expect(policyExplain?.outputSchema).toBe(PolicyExplainResultSchema);
    expect(policyExplain?.annotations).toEqual(readOnlyAnnotations);
    expect(prepareCodexTask).toBeDefined();
    expect(prepareCodexTask?.inputSchema).toBe(DelegationTaskV3ToolInputSchema);
    expect(prepareCodexTask?.outputSchema).toBe(DelegationPreparedResultV3Schema);
    expect(prepareCodexTask?.annotations).toEqual(readOnlyAnnotations);
    expect(writeCodexTask).toBeDefined();
    expect(writeCodexTask?.inputSchema).toBe(DelegationTaskV3WriteToolInputSchema);
    expect(writeCodexTask?.outputSchema).toBe(DelegationWriteResultV3Schema);
    expect(writeCodexTask?.annotations).toEqual(writeAnnotations);
    expect(agentRuns).toBeDefined();
    expect(agentRuns?.inputSchema).toBe(AgentRunsInputSchema);
    expect(agentRuns?.outputSchema).toBe(AgentRunsResultSchema);
    expect(agentRuns?.annotations).toEqual(readOnlyAnnotations);
    expect(writeAgentReply).toBeDefined();
    expect(writeAgentReply?.inputSchema).toBe(AgentReplyInputSchema);
    expect(writeAgentReply?.outputSchema).toBe(AgentReplyResultSchema);
    expect(writeAgentReply?.annotations).toEqual(writeAnnotations);
    expect(codexReview).toBeDefined();
    expect(codexReview?.inputSchema).toBe(CodexReviewInputSchema);
    expect(codexReview?.outputSchema).toBe(CodexReviewResultSchema);
    expect(codexReview?.annotations).toEqual(readOnlyAnnotations);
    expect(writeCodexReview).toBeDefined();
    expect(writeCodexReview?.inputSchema).toBe(CodexReviewWriteInputSchema);
    expect(writeCodexReview?.outputSchema).toBe(CodexReviewWriteResultSchema);
    expect(writeCodexReview?.annotations).toEqual(writeAnnotations);
    expect(lastWrite).toBeDefined();
    expect(lastWrite?.inputSchema).toBe(LastWriteInputSchema);
    expect(lastWrite?.outputSchema).toBe(LastWriteResultSchema);
    expect(lastWrite?.annotations).toEqual(readOnlyAnnotations);
    expect(decisionMemory).toBeDefined();
    expect(decisionMemory?.inputSchema).toBe(DecisionLogInputSchema);
    expect(decisionMemory?.outputSchema).toBe(DecisionLogResultSchema);
    expect(decisionMemory?.annotations).toEqual(readOnlyAnnotations);
    expect(contextMap).toBeDefined();
    expect(contextMap?.inputSchema).toBe(ContextMapInputSchema);
    expect(contextMap?.outputSchema).toBe(ContextMapResultSchema);
    expect(contextMap?.annotations).toEqual(readOnlyAnnotations);
    expect(symbolContext).toBeDefined();
    expect(symbolContext?.inputSchema).toBe(SymbolContextInputSchema);
    expect(symbolContext?.outputSchema).toBe(SymbolContextResultSchema);
    expect(symbolContext?.annotations).toEqual(readOnlyAnnotations);
    expect(failureDiagnose).toBeDefined();
    expect(failureDiagnose?.inputSchema).toBe(FailureDiagnoseInputSchema);
    expect(failureDiagnose?.outputSchema).toBe(FailureDiagnoseResultSchema);
    expect(failureDiagnose?.annotations).toEqual(readOnlyAnnotations);
    expect(semanticReview).toBeDefined();
    expect(semanticReview?.inputSchema).toBe(SemanticReviewInputSchema);
    expect(semanticReview?.outputSchema).toBe(SemanticReviewResultSchema);
    expect(semanticReview?.annotations).toEqual(readOnlyAnnotations);
    expect(shipReview).toBeDefined();
    expect(ShipReviewInputSchema).toBe(SemanticReviewInputSchema);
    expect(shipReview?.inputSchema).toBe(ShipReviewToolInputSchema);
    expect(shipReview?.outputSchema).toBe(ShipReviewResultSchema);
    expect(shipReview?.annotations).toEqual(readOnlyAnnotations);
    expect(toolCatalog.some((tool) => (tool.name as string) === "repo_decision_log")).toBe(false);
    expect((toolContracts as Record<string, unknown>).repo_decision_log).toBeUndefined();
    expect(toolCatalog.some((tool) => (tool.name as string) === "repo_plan_review")).toBe(false);
    expect((toolContracts as Record<string, unknown>).repo_plan_review).toBeUndefined();
    for (const removedTool of ["repo_git_stage", "repo_git_unstage", "repo_git_commit", "repo_next_action"]) {
      expect(toolCatalog.some((tool) => (tool.name as string) === removedTool)).toBe(false);
      expect((toolContracts as Record<string, unknown>)[removedTool]).toBeUndefined();
    }
    expect(writeFile).toBeDefined();
    expect(writeFile?.inputSchema).toBe(WriteFileInputSchema);
    expect(writeFile?.outputSchema).toBe(WriteFileResultSchema);
    expect(writeFile?.annotations).toEqual(writeAnnotations);
    expect(writeChanges).toBeDefined();
    expect(writeChanges?.inputSchema).toBe(WriteChangesInputSchema);
    expect(writeChanges?.outputSchema).toBe(WriteChangesResultSchema);
    expect(writeChanges?.annotations).toEqual(writeAnnotations);
    expect(writeHandoff).toBeDefined();
    expect(writeHandoff?.inputSchema).toBe(HandoffInputSchema);
    expect(writeHandoff?.outputSchema).toBe(HandoffResultSchema);
    expect(writeHandoff?.annotations).toEqual(writeAnnotations);
    expect(stageCommit).toBeDefined();
    expect(stageCommit?.inputSchema).toBe(GitStageCommitInputSchema);
    expect(stageCommit?.outputSchema).toBe(GitStageCommitResultSchema);
    expect(stageCommit?.annotations).toEqual(writeAnnotations);
    expect(recover).toBeDefined();
    expect(recover?.inputSchema).toBe(GitRecoverInputSchema);
    expect(recover?.outputSchema).toBe(GitRecoverResultSchema);
    expect(recover?.annotations).toEqual(writeAnnotations);
    expect(validate).toBeDefined();
    expect(validate?.inputSchema).toBe(ValidateInputSchema);
    expect(validate?.outputSchema).toBe(ValidateResultSchema);
    expect(validate?.annotations).toEqual(writeAnnotations);
    expect(startWorkSession).toBeDefined();
    expect(startWorkSession?.inputSchema).toBe(StartWorkSessionInputSchema);
    expect(startWorkSession?.outputSchema).toBe(StartWorkSessionResultSchema);
    expect(startWorkSession?.annotations).toEqual(writeAnnotations);
    expect(updateWorkSession).toBeDefined();
    expect(updateWorkSession?.inputSchema).toBe(UpdateWorkSessionInputSchema);
    expect(updateWorkSession?.outputSchema).toBe(UpdateWorkSessionResultSchema);
    expect(updateWorkSession?.annotations).toEqual(writeAnnotations);
    expect(currentWorkSession).toBeDefined();
    expect(currentWorkSession?.inputSchema).toBe(CurrentWorkSessionInputSchema);
    expect(currentWorkSession?.outputSchema).toBe(CurrentWorkSessionResultSchema);
    expect(currentWorkSession?.annotations).toEqual(readOnlyAnnotations);
    const restorePaths = toolCatalog.find((tool) => tool.name === "repo_git_restore_paths");
    expect(restorePaths).toBeDefined();
    expect(restorePaths?.inputSchema).toBe(GitRestorePathsInputSchema);
    expect(restorePaths?.outputSchema).toBe(GitRestorePathsResultSchema);
    expect(restorePaths?.annotations).toEqual(writeAnnotations);

    expect(isMutatingToolName("repo_git_review")).toBe(false);
    expect(isMutatingToolName("repo_last_write")).toBe(false);
  });

  test("internal registry composes exact packages without changing the canonical surface", () => {
    expect(toolRegistry).toBe(toolCatalog);
    expect(toolRegistry.map((tool) => tool.name)).toEqual(CANONICAL_TOOL_ORDER);
    expect(new Set(CANONICAL_TOOL_ORDER).size).toBe(46);
    expect([...CANONICAL_TOOL_ORDER].sort()).toEqual(Object.keys(toolContracts).sort());

    expect(toolsForPackage("developer").map((tool) => tool.name)).toEqual([
      "repo_list_roots",
      "repo_policy_explain",
      "repo_last_write",
      "repo_tree",
      "repo_search",
      "repo_fetch_file",
      "repo_read_many",
      "repo_context_map",
      "repo_symbol_context",
      "repo_ship_review",
      "repo_git_status",
      "repo_git_diff",
      "repo_git_review",
      "repo_write_stage_commit",
      "repo_write_recover",
      "repo_project_brief",
      "repo_change_plan",
      "repo_validate",
      "repo_start_work_session",
      "repo_update_work_session",
      "repo_current_work_session",
      "repo_write_file",
      "repo_write_changes",
      "repo_write_handoff"
    ]);
    expect(toolsForPackage("delegation")).toHaveLength(7);
    expect(toolsForPackage("patchsets")).toHaveLength(4);
    expect(toolsForPackage("advanced_operations")).toHaveLength(6);
    expect(toolsForPackage("diagnostics_and_discovery")).toHaveLength(4);
    expect(toolsForPackage("code_index")).toHaveLength(1);

    for (const tool of toolRegistry) {
      expect(tool.tier).toBe(tool.package === "developer" ? "default" : "specialist");
      expect(tool.requiredCapabilities).toEqual(tool.name === "repo_code_index" ? ["code_intelligence"] : []);
    }
  });

  test("public delegation tools accept v3 tasks and reject removed v2 creation fields", () => {
    const common = {
      repo_id: "fixture",
      title: "Product-grounded delegation",
      assignment: "Create a coherent outcome without prescribing every internal implementation step.",
      outcome: {
        beneficiary: "Repository operator",
        current_problem: "Repeated technical tasks can lose the intended product outcome.",
        desired_outcome: "The implementation remains product-aware and complete.",
        why_now: "New task creation is being cut over to Delegation v3."
      },
      starting_points: ["src/**"],
      authorization_scope: ["src/**", "tests/**"],
      forbidden_paths: [],
      hard_constraints: ["Preserve repository safety boundaries."],
      must_preserve: ["Historical v1 and v2 runs remain reviewable."],
      explicit_exclusions: ["Do not add arbitrary shell execution."],
      technical_acceptance_criteria: ["Typecheck and tests pass."],
      runner: { mode: "manual" as const }
    };

    expect(DelegationTaskV3ToolInputSchema.safeParse({
      ...common,
      task_kind: "product_slice",
      product_alignment: {
        primary_user_id: "repo-operator",
        job_ids: ["delegate-coherent-work"],
        user_problem: "The operator must repeatedly supervise implementation details.",
        product_goal: "Preserve product intent while delegating coherent work.",
        additional_must_not_become: [],
        product_acceptance_criteria: ["The user and product outcome remain explicit."]
      }
    }).success).toBe(true);
    expect(DelegationTaskV3ToolInputSchema.safeParse({
      ...common,
      task_kind: "technical_infrastructure",
      technical_context: { enabling_value: "Give delegation services one product-aware contract." }
    }).success).toBe(true);
    expect(DelegationTaskV3ToolInputSchema.safeParse({
      ...common,
      task_kind: "security_or_migration",
      security_context: {
        protected_contract: "Prompt and manifest identity remain bound.",
        failure_risk: "A compatibility fallback could write an unsafe task."
      }
    }).success).toBe(true);

    for (const legacy of [
      { objective: "legacy" },
      { context_summary: "legacy" },
      { inspect_first: ["src/app.ts"] },
      { allowed_paths: ["src/**"] },
      { implementation_scope: { include: ["legacy"] } },
      { acceptance_criteria: ["legacy"] },
      { verification_commands: ["npm test"] },
      { parent_run_id: "2026-01-01T000000Z-parent" },
      { include_prompt: true }
    ]) {
      expect(DelegationTaskV3WriteToolInputSchema.safeParse({
        ...common,
        task_kind: "technical_infrastructure",
        technical_context: { enabling_value: "Enable coherent delegation." },
        ...legacy
      }).success).toBe(false);
    }
  });

  test("v3 task service does not import legacy task or renderer implementations", () => {
    const source = readFileSync("src/services/delegation-v3-task-service.ts", "utf8");
    expect(source).not.toContain("codex-task-service");
    expect(source).not.toContain("codex-task-renderer");
    expect(source).not.toContain("legacy/codex-v2");
  });

  test("handoff intent is routed to repo_write_handoff description only", () => {
    const writeFile = toolCatalog.find((tool) => tool.name === "repo_write_file");
    const writeChanges = toolCatalog.find((tool) => tool.name === "repo_write_changes");
    const writeHandoff = toolCatalog.find((tool) => tool.name === "repo_write_handoff");
    const handoffTerms = /handoff|handoffs|resume note|session handoff/i;

    expect(writeFile?.description).not.toMatch(handoffTerms);
    expect(writeChanges?.description).not.toMatch(handoffTerms);

    expect(writeHandoff?.description).toContain("skapa handoff");
    expect(writeHandoff?.description).toContain("create handoff");
    expect(writeHandoff?.description).toContain("skriv handoff");
    expect(writeHandoff?.description).toContain("session handoff");
    expect(writeHandoff?.description).toContain("resume note");
    expect(writeHandoff?.description).toContain("local-only ChatGPT handoff");
    expect(writeHandoff?.description).toContain("current.local.md");
    expect(writeHandoff?.description).toContain(".chatgpt/handoffs/*.local.md");
  });

  test("receipt files are ignored by git", () => {
    const gitignore = readFileSync(".gitignore", "utf8");

    expect(gitignore).toContain(".chatgpt/operations/*.json");
  });

  test("repo_git_review is read-only and does not expose no-op diff hunk input", () => {
    const reviewTool = toolCatalog.find((tool) => tool.name === "repo_git_review");

    expect(reviewTool?.annotations).toEqual(readOnlyAnnotations);
    expect(Object.keys(reviewTool?.inputSchema.shape ?? {}).sort()).toEqual([
      "detail",
      "max_files",
      "mode",
      "paths",
      "repo_id"
    ]);
  });

  test("repo_git_review audit metadata omits changed path lists", () => {
    const event = createAuditEvent({
      tool: "repo_git_review",
      repo_id: "fixture",
      counts: { changed: 2, recommended: 1 },
      truncated: false,
      warnings: []
    });

    expect(event).toEqual({
      tool: "repo_git_review",
      repo_id: "fixture",
      counts: { changed: 2, recommended: 1 },
      truncated: false,
      warnings: []
    });
    expect("paths" in event).toBe(false);
  });

  test("mutating tool schemas describe every input and output field", () => {
    expectFieldDescriptions([
      ["repo_last_write.repo_id", LastWriteInputSchema.shape.repo_id],
      ["repo_last_write.ok", LastWriteResultSchema.shape.ok],
      ["repo_last_write.found", LastWriteResultSchema.shape.found],
      ["repo_last_write.receipt", LastWriteResultSchema.shape.receipt],
      ["repo_last_write.next_tool_payloads", LastWriteResultSchema.shape.next_tool_payloads],
      ["repo_last_write.warnings", LastWriteResultSchema.shape.warnings],
      ["repo_operation_ledger.repo_id", OperationLedgerInputSchema.shape.repo_id],
      ["repo_operation_ledger.limit", OperationLedgerInputSchema.shape.limit],
      ["repo_operation_ledger.cursor", OperationLedgerInputSchema.shape.cursor],
      ["repo_operation_ledger.after_operation_id", OperationLedgerInputSchema.shape.after_operation_id],
      ["repo_operation_ledger.ok", OperationLedgerResultSchema.shape.ok],
      ["repo_operation_ledger.repo_id", OperationLedgerResultSchema.shape.repo_id],
      ["repo_operation_ledger.events", OperationLedgerResultSchema.shape.events],
      ["repo_operation_ledger.next_cursor", OperationLedgerResultSchema.shape.next_cursor],
      ["repo_operation_ledger.warnings", OperationLedgerResultSchema.shape.warnings],
      ["repo_write_file.repo_id", WriteFileInputSchema.shape.repo_id],
      ["repo_write_file.path", WriteFileInputSchema.shape.path],
      ["repo_write_file.action", WriteFileInputSchema.shape.action],
      ["repo_write_file.content", WriteFileInputSchema.shape.content],
      ["repo_write_file.find", WriteFileInputSchema.shape.find],
      ["repo_write_file.replace", WriteFileInputSchema.shape.replace],
      ["repo_write_file.create_dirs", WriteFileInputSchema.shape.create_dirs],
      ["repo_write_file.dry_run", WriteFileInputSchema.shape.dry_run],
      ["repo_write_file.expected_old_sha256", WriteFileInputSchema.shape.expected_old_sha256],
      ["repo_write_file.expected_missing", WriteFileInputSchema.shape.expected_missing],
      ["repo_write_file.expected_head_sha", WriteFileInputSchema.shape.expected_head_sha],
      ["repo_write_file.reason", WriteFileInputSchema.shape.reason],
      ["repo_write_file.ok", WriteFileResultSchema.shape.ok],
      ["repo_write_file.path", WriteFileResultSchema.shape.path],
      ["repo_write_file.action", WriteFileResultSchema.shape.action],
      ["repo_write_file.dry_run", WriteFileResultSchema.shape.dry_run],
      ["repo_write_file.changed", WriteFileResultSchema.shape.changed],
      ["repo_write_file.created", WriteFileResultSchema.shape.created],
      ["repo_write_file.bytes_written", WriteFileResultSchema.shape.bytes_written],
      ["repo_write_file.old_sha256", WriteFileResultSchema.shape.old_sha256],
      ["repo_write_file.new_sha256", WriteFileResultSchema.shape.new_sha256],
      ["repo_write_file.summary", WriteFileResultSchema.shape.summary],
      ["repo_write_file.warnings", WriteFileResultSchema.shape.warnings],
      ["repo_write_file.operation_receipt", WriteFileResultSchema.shape.operation_receipt]
    ]);

    expectFieldDescriptions([
      ["repo_prepare_patchset.repo_id", PatchsetPrepareInputSchema.shape.repo_id],
      ["repo_prepare_patchset.intent", PatchsetPrepareInputSchema.shape.intent],
      ["repo_prepare_patchset.base_head_sha", PatchsetPrepareInputSchema.shape.base_head_sha],
      ["repo_prepare_patchset.files", PatchsetPrepareInputSchema.shape.files],
      ["repo_prepare_patchset.ok", PatchsetPrepareResultSchema.shape.ok],
      ["repo_prepare_patchset.patchset_id", PatchsetPrepareResultSchema.shape.patchset_id],
      ["repo_prepare_patchset.manifest_path", PatchsetPrepareResultSchema.shape.manifest_path],
      ["repo_apply_patchset.repo_id", PatchsetApplyInputSchema.shape.repo_id],
      ["repo_apply_patchset.patchset_id", PatchsetApplyInputSchema.shape.patchset_id],
      ["repo_apply_patchset.expected_head_sha", PatchsetApplyInputSchema.shape.expected_head_sha],
      ["repo_apply_patchset.ok", PatchsetApplyResultSchema.shape.ok],
      ["repo_apply_patchset.operation_id", PatchsetApplyResultSchema.shape.operation_id],
      ["repo_review_patchset.repo_id", PatchsetReviewInputSchema.shape.repo_id],
      ["repo_review_patchset.patchset_id", PatchsetReviewInputSchema.shape.patchset_id],
      ["repo_review_patchset.ok", PatchsetReviewResultSchema.shape.ok],
      ["repo_review_patchset.git_review", PatchsetReviewResultSchema.shape.git_review],
      ["repo_review_patchset.rolled_back", PatchsetReviewResultSchema.shape.rolled_back],
      ["repo_rollback_patchset.repo_id", PatchsetRollbackInputSchema.shape.repo_id],
      ["repo_rollback_patchset.patchset_id", PatchsetRollbackInputSchema.shape.patchset_id],
      ["repo_rollback_patchset.expected_head_sha", PatchsetRollbackInputSchema.shape.expected_head_sha],
      ["repo_rollback_patchset.dry_run", PatchsetRollbackInputSchema.shape.dry_run],
      ["repo_rollback_patchset.ok", PatchsetRollbackResultSchema.shape.ok],
      ["repo_rollback_patchset.restored_paths", PatchsetRollbackResultSchema.shape.restored_paths],
      ["repo_rollback_patchset.deleted_paths", PatchsetRollbackResultSchema.shape.deleted_paths],
      ["repo_rollback_patchset.operation_receipt", PatchsetRollbackResultSchema.shape.operation_receipt],
      ["repo_validate.repo_id", ValidateInputSchema.shape.repo_id],
      ["repo_validate.profile", ValidateInputSchema.shape.profile],
      ["repo_validate.dry_run", ValidateInputSchema.shape.dry_run],
      ["repo_validate.timeout_ms", ValidateInputSchema.shape.timeout_ms],
      ["repo_validate.ok", ValidateResultSchema.shape.ok],
      ["repo_validate.status", ValidateResultSchema.shape.status],
      ["repo_validate.commands", ValidateResultSchema.shape.commands],
      ["repo_validate.counts", ValidateResultSchema.shape.counts],
      ["repo_validate.warnings", ValidateResultSchema.shape.warnings],
      ["repo_start_work_session.repo_id", StartWorkSessionInputSchema.shape.repo_id],
      ["repo_start_work_session.title", StartWorkSessionInputSchema.shape.title],
      ["repo_start_work_session.objective", StartWorkSessionInputSchema.shape.objective],
      ["repo_start_work_session.next_action", StartWorkSessionInputSchema.shape.next_action],
      ["repo_start_work_session.dry_run", StartWorkSessionInputSchema.shape.dry_run],
      ["repo_start_work_session.ok", StartWorkSessionResultSchema.shape.ok],
      ["repo_start_work_session.session", StartWorkSessionResultSchema.shape.session],
      ["repo_start_work_session.next_tool_payloads", StartWorkSessionResultSchema.shape.next_tool_payloads],
      ["repo_update_work_session.repo_id", UpdateWorkSessionInputSchema.shape.repo_id],
      ["repo_update_work_session.work_session_id", UpdateWorkSessionInputSchema.shape.work_session_id],
      ["repo_update_work_session.next_action", UpdateWorkSessionInputSchema.shape.next_action],
      ["repo_update_work_session.ok", UpdateWorkSessionResultSchema.shape.ok],
      ["repo_update_work_session.session", UpdateWorkSessionResultSchema.shape.session],
      ["repo_current_work_session.repo_id", CurrentWorkSessionInputSchema.shape.repo_id],
      ["repo_current_work_session.work_session_id", CurrentWorkSessionInputSchema.shape.work_session_id],
      ["repo_current_work_session.ok", CurrentWorkSessionResultSchema.shape.ok],
      ["repo_current_work_session.lookup_source", CurrentWorkSessionResultSchema.shape.lookup_source],
      ["repo_current_work_session.found", CurrentWorkSessionResultSchema.shape.found],
      ["repo_current_work_session.continuity_state", CurrentWorkSessionResultSchema.shape.continuity_state],
      ["repo_current_work_session.session", CurrentWorkSessionResultSchema.shape.session],
      ["repo_current_work_session.warnings", CurrentWorkSessionResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_write_changes.repo_id", WriteChangesInputSchema.shape.repo_id],
      ["repo_write_changes.changes", WriteChangesInputSchema.shape.changes],
      ["repo_write_changes.dry_run", WriteChangesInputSchema.shape.dry_run],
      ["repo_write_changes.expected_head_sha", WriteChangesInputSchema.shape.expected_head_sha],
      ["repo_write_changes.reason", WriteChangesInputSchema.shape.reason],
      ["repo_write_changes.ok", WriteChangesResultSchema.shape.ok],
      ["repo_write_changes.dry_run", WriteChangesResultSchema.shape.dry_run],
      ["repo_write_changes.changed_paths", WriteChangesResultSchema.shape.changed_paths],
      ["repo_write_changes.files", WriteChangesResultSchema.shape.files],
      ["repo_write_changes.files.path", WriteChangesResultSchema.shape.files.element.shape.path],
      ["repo_write_changes.files.type", WriteChangesResultSchema.shape.files.element.shape.type],
      ["repo_write_changes.files.changed", WriteChangesResultSchema.shape.files.element.shape.changed],
      ["repo_write_changes.files.created", WriteChangesResultSchema.shape.files.element.shape.created],
      ["repo_write_changes.files.bytes_written", WriteChangesResultSchema.shape.files.element.shape.bytes_written],
      ["repo_write_changes.files.old_sha256", WriteChangesResultSchema.shape.files.element.shape.old_sha256],
      ["repo_write_changes.files.new_sha256", WriteChangesResultSchema.shape.files.element.shape.new_sha256],
      ["repo_write_changes.files.summary", WriteChangesResultSchema.shape.files.element.shape.summary],
      ["repo_write_changes.counts", WriteChangesResultSchema.shape.counts],
      ["repo_write_changes.counts.requested", WriteChangesResultSchema.shape.counts.shape.requested],
      ["repo_write_changes.counts.changed", WriteChangesResultSchema.shape.counts.shape.changed],
      ["repo_write_changes.counts.created", WriteChangesResultSchema.shape.counts.shape.created],
      ["repo_write_changes.counts.unchanged", WriteChangesResultSchema.shape.counts.shape.unchanged],
      ["repo_write_changes.summary", WriteChangesResultSchema.shape.summary],
      ["repo_write_changes.warnings", WriteChangesResultSchema.shape.warnings],
      ["repo_write_changes.next_steps", WriteChangesResultSchema.shape.next_steps],
      ["repo_write_changes.operation_receipt", WriteChangesResultSchema.shape.operation_receipt]
    ]);

    expectFieldDescriptions([
      ["repo_write_handoff.repo_id", HandoffInputSchema.shape.repo_id],
      ["repo_write_handoff.title", HandoffInputSchema.shape.title],
      ["repo_write_handoff.current_track", HandoffInputSchema.shape.current_track],
      ["repo_write_handoff.current_state", HandoffInputSchema.shape.current_state],
      ["repo_write_handoff.why", HandoffInputSchema.shape.why],
      ["repo_write_handoff.completed_work", HandoffInputSchema.shape.completed_work],
      ["repo_write_handoff.decisions", HandoffInputSchema.shape.decisions],
      ["repo_write_handoff.workflow", HandoffInputSchema.shape.workflow],
      ["repo_write_handoff.constraints", HandoffInputSchema.shape.constraints],
      ["repo_write_handoff.next_steps", HandoffInputSchema.shape.next_steps],
      ["repo_write_handoff.important_files", HandoffInputSchema.shape.important_files],
      ["repo_write_handoff.risks", HandoffInputSchema.shape.risks],
      ["repo_write_handoff.open_questions", HandoffInputSchema.shape.open_questions],
      ["repo_write_handoff.update_current", HandoffInputSchema.shape.update_current],
      ["repo_write_handoff.dry_run", HandoffInputSchema.shape.dry_run],
      ["repo_write_handoff.ok", HandoffResultSchema.shape.ok],
      ["repo_write_handoff.dry_run", HandoffResultSchema.shape.dry_run],
      ["repo_write_handoff.handoff_path", HandoffResultSchema.shape.handoff_path],
      ["repo_write_handoff.current_path", HandoffResultSchema.shape.current_path],
      ["repo_write_handoff.updated_current", HandoffResultSchema.shape.updated_current],
      ["repo_write_handoff.branch", HandoffResultSchema.shape.branch],
      ["repo_write_handoff.head_sha", HandoffResultSchema.shape.head_sha],
      ["repo_write_handoff.clean", HandoffResultSchema.shape.clean],
      ["repo_write_handoff.startup_prompt", HandoffResultSchema.shape.startup_prompt],
      ["repo_write_handoff.current_next_step", HandoffResultSchema.shape.current_next_step],
      ["repo_write_handoff.warnings", HandoffResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_write_stage.repo_id", GitStageInputSchema.shape.repo_id],
      ["repo_write_stage.paths", GitStageInputSchema.shape.paths],
      ["repo_write_stage.expected_head_sha", GitStageInputSchema.shape.expected_head_sha],
      ["repo_write_stage.dry_run", GitStageInputSchema.shape.dry_run],
      ["repo_write_stage.reason", GitStageInputSchema.shape.reason],
      ["repo_write_stage.ok", GitStageResultSchema.shape.ok],
      ["repo_write_stage.dry_run", GitStageResultSchema.shape.dry_run],
      ["repo_write_stage.head_sha", GitStageResultSchema.shape.head_sha],
      ["repo_write_stage.staged_paths", GitStageResultSchema.shape.staged_paths],
      ["repo_write_stage.skipped", GitStageResultSchema.shape.skipped],
      ["repo_write_stage.skipped.path", GitStageResultSchema.shape.skipped.element.shape.path],
      ["repo_write_stage.skipped.reason", GitStageResultSchema.shape.skipped.element.shape.reason],
      ["repo_write_stage.warnings", GitStageResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_write_unstage.repo_id", GitUnstageInputSchema.shape.repo_id],
      ["repo_write_unstage.paths", GitUnstageInputSchema.shape.paths],
      ["repo_write_unstage.expected_head_sha", GitUnstageInputSchema.shape.expected_head_sha],
      ["repo_write_unstage.dry_run", GitUnstageInputSchema.shape.dry_run],
      ["repo_write_unstage.reason", GitUnstageInputSchema.shape.reason],
      ["repo_write_unstage.ok", GitUnstageResultSchema.shape.ok],
      ["repo_write_unstage.dry_run", GitUnstageResultSchema.shape.dry_run],
      ["repo_write_unstage.head_sha", GitUnstageResultSchema.shape.head_sha],
      ["repo_write_unstage.unstaged_paths", GitUnstageResultSchema.shape.unstaged_paths],
      ["repo_write_unstage.skipped", GitUnstageResultSchema.shape.skipped],
      ["repo_write_unstage.skipped.path", GitUnstageResultSchema.shape.skipped.element.shape.path],
      ["repo_write_unstage.skipped.reason", GitUnstageResultSchema.shape.skipped.element.shape.reason],
      ["repo_write_unstage.warnings", GitUnstageResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_git_restore_paths.repo_id", GitRestorePathsInputSchema.shape.repo_id],
      ["repo_git_restore_paths.paths", GitRestorePathsInputSchema.shape.paths],
      ["repo_git_restore_paths.expected_head_sha", GitRestorePathsInputSchema.shape.expected_head_sha],
      ["repo_git_restore_paths.dry_run", GitRestorePathsInputSchema.shape.dry_run],
      ["repo_git_restore_paths.reason", GitRestorePathsInputSchema.shape.reason],
      ["repo_git_restore_paths.ok", GitRestorePathsResultSchema.shape.ok],
      ["repo_git_restore_paths.dry_run", GitRestorePathsResultSchema.shape.dry_run],
      ["repo_git_restore_paths.head_sha", GitRestorePathsResultSchema.shape.head_sha],
      ["repo_git_restore_paths.restored_paths", GitRestorePathsResultSchema.shape.restored_paths],
      ["repo_git_restore_paths.skipped", GitRestorePathsResultSchema.shape.skipped],
      ["repo_git_restore_paths.skipped.path", GitRestorePathsResultSchema.shape.skipped.element.shape.path],
      ["repo_git_restore_paths.skipped.reason", GitRestorePathsResultSchema.shape.skipped.element.shape.reason],
      ["repo_git_restore_paths.warnings", GitRestorePathsResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_write_commit.repo_id", GitCommitInputSchema.shape.repo_id],
      ["repo_write_commit.message", GitCommitInputSchema.shape.message],
      ["repo_write_commit.expected_head_sha", GitCommitInputSchema.shape.expected_head_sha],
      ["repo_write_commit.expected_staged_paths", GitCommitInputSchema.shape.expected_staged_paths],
      ["repo_write_commit.dry_run", GitCommitInputSchema.shape.dry_run],
      ["repo_write_commit.reason", GitCommitInputSchema.shape.reason],
      ["repo_write_commit.ok", GitCommitResultSchema.shape.ok],
      ["repo_write_commit.dry_run", GitCommitResultSchema.shape.dry_run],
      ["repo_write_commit.head_before", GitCommitResultSchema.shape.head_before],
      ["repo_write_commit.head_after", GitCommitResultSchema.shape.head_after],
      ["repo_write_commit.commit_sha", GitCommitResultSchema.shape.commit_sha],
      ["repo_write_commit.committed_paths", GitCommitResultSchema.shape.committed_paths],
      ["repo_write_commit.warnings", GitCommitResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_write_stage_commit.repo_id", GitStageCommitInputSchema.shape.repo_id],
      ["repo_write_stage_commit.paths", GitStageCommitInputSchema.shape.paths],
      ["repo_write_stage_commit.message", GitStageCommitInputSchema.shape.message],
      ["repo_write_stage_commit.expected_head_sha", GitStageCommitInputSchema.shape.expected_head_sha],
      ["repo_write_stage_commit.dry_run", GitStageCommitInputSchema.shape.dry_run],
      ["repo_write_stage_commit.reason", GitStageCommitInputSchema.shape.reason],
      ["repo_write_stage_commit.ok", GitStageCommitResultSchema.shape.ok],
      ["repo_write_stage_commit.dry_run", GitStageCommitResultSchema.shape.dry_run],
      ["repo_write_stage_commit.head_before", GitStageCommitResultSchema.shape.head_before],
      ["repo_write_stage_commit.head_after", GitStageCommitResultSchema.shape.head_after],
      ["repo_write_stage_commit.commit_sha", GitStageCommitResultSchema.shape.commit_sha],
      ["repo_write_stage_commit.staged_paths", GitStageCommitResultSchema.shape.staged_paths],
      ["repo_write_stage_commit.committed_paths", GitStageCommitResultSchema.shape.committed_paths],
      ["repo_write_stage_commit.remaining_changes", GitStageCommitResultSchema.shape.remaining_changes],
      ["repo_write_stage_commit.clean_after", GitStageCommitResultSchema.shape.clean_after],
      ["repo_write_stage_commit.warnings", GitStageCommitResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_write_recover.repo_id", GitRecoverInputSchema.shape.repo_id],
      ["repo_write_recover.expected_head_sha", GitRecoverInputSchema.shape.expected_head_sha],
      ["repo_write_recover.unstage_paths", GitRecoverInputSchema.shape.unstage_paths],
      ["repo_write_recover.restore_paths", GitRecoverInputSchema.shape.restore_paths],
      ["repo_write_recover.cleanup_paths", GitRecoverInputSchema.shape.cleanup_paths],
      ["repo_write_recover.dry_run", GitRecoverInputSchema.shape.dry_run],
      ["repo_write_recover.reason", GitRecoverInputSchema.shape.reason],
      ["repo_write_recover.ok", GitRecoverResultSchema.shape.ok],
      ["repo_write_recover.dry_run", GitRecoverResultSchema.shape.dry_run],
      ["repo_write_recover.head_sha", GitRecoverResultSchema.shape.head_sha],
      ["repo_write_recover.unstaged_paths", GitRecoverResultSchema.shape.unstaged_paths],
      ["repo_write_recover.restored_paths", GitRecoverResultSchema.shape.restored_paths],
      ["repo_write_recover.deleted", GitRecoverResultSchema.shape.deleted],
      ["repo_write_recover.deleted.path", GitRecoverResultSchema.shape.deleted.element.shape.path],
      ["repo_write_recover.deleted.type", GitRecoverResultSchema.shape.deleted.element.shape.type],
      ["repo_write_recover.skipped", GitRecoverResultSchema.shape.skipped],
      ["repo_write_recover.skipped.path", GitRecoverResultSchema.shape.skipped.element.shape.path],
      ["repo_write_recover.skipped.reason", GitRecoverResultSchema.shape.skipped.element.shape.reason],
      ["repo_write_recover.remaining_changes", GitRecoverResultSchema.shape.remaining_changes],
      ["repo_write_recover.clean_after", GitRecoverResultSchema.shape.clean_after],
      ["repo_write_recover.warnings", GitRecoverResultSchema.shape.warnings]
    ]);

    expectFieldDescriptions([
      ["repo_cleanup_paths.repo_id", CleanupPathsInputSchema.shape.repo_id],
      ["repo_cleanup_paths.paths", CleanupPathsInputSchema.shape.paths],
      ["repo_cleanup_paths.dry_run", CleanupPathsInputSchema.shape.dry_run],
      ["repo_cleanup_paths.reason", CleanupPathsInputSchema.shape.reason],
      ["repo_cleanup_paths.ok", CleanupPathsResultSchema.shape.ok],
      ["repo_cleanup_paths.dry_run", CleanupPathsResultSchema.shape.dry_run],
      ["repo_cleanup_paths.deleted", CleanupPathsResultSchema.shape.deleted],
      ["repo_cleanup_paths.deleted.path", CleanupPathsResultSchema.shape.deleted.element.shape.path],
      ["repo_cleanup_paths.deleted.type", CleanupPathsResultSchema.shape.deleted.element.shape.type],
      ["repo_cleanup_paths.skipped", CleanupPathsResultSchema.shape.skipped],
      ["repo_cleanup_paths.skipped.path", CleanupPathsResultSchema.shape.skipped.element.shape.path],
      ["repo_cleanup_paths.skipped.reason", CleanupPathsResultSchema.shape.skipped.element.shape.reason],
      ["repo_cleanup_paths.warnings", CleanupPathsResultSchema.shape.warnings]
    ]);
  });

  test("repo_write_changes schema accepts grouped same-file exact-match edits", () => {
    const parsed = WriteChangesInputSchema.safeParse({
      repo_id: "fixture",
      changes: [
        {
          type: "edit",
          path: "src/app.ts",
          edits: [
            { type: "replace", find: "const enabled = false;", replace: "const enabled = true;" },
            { type: "insert_before", find: "export function run() {", content: "const started = true;\n" },
            { type: "insert_after", find: "export function run() {", content: "\n  console.log('running');" }
          ]
        }
      ]
    });

    expect(parsed.error?.issues).toBeUndefined();
  });

  test("repo_write_changes schema rejects unsupported grouped edit operations", () => {
    const parsed = WriteChangesInputSchema.safeParse({
      repo_id: "fixture",
      changes: [
        {
          type: "edit",
          path: "src/app.ts",
          edits: [
            { type: "append", find: "export function run() {", content: "unsupported\n" }
          ]
        }
      ]
    });

    expect(parsed.success).toBe(false);
  });

  test("repo_git_review schema accepts composite recover payloads", () => {
    const parsed = GitReviewResultSchema.safeParse({
      ok: true,
      detail: "full",
      branch: "main",
      head_sha: "0".repeat(40),
      clean: false,
      changed_paths: [],
      diff_summary: {
        file_count: 0,
        truncated: false,
        files: []
      },
      recommendation: {
        ready_to_stage: false,
        recommended_stage_paths: [],
        excluded_paths: [],
        suggested_commit_message: "No changes to commit",
        risk_level: "low",
        warnings: []
      },
      delegation_gate: {
        status: "not_applicable",
        requested_paths: [],
        applicable_runs: [],
        blocking_reasons: [],
        warnings: [],
        truncated: false
      },
      ship_readiness: {
        validation: { status: "missing" }
      },
      next_tool_payloads: {
        repo_write_recover_dry_run: {
          repo_id: "fixture",
          expected_head_sha: "0".repeat(40),
          unstage_paths: ["docs/a.md"],
          restore_paths: ["docs/a.md"],
          cleanup_paths: [".chatgpt/tool-tests/generated.md"],
          dry_run: true
        },
        repo_write_recover_actual: {
          repo_id: "fixture",
          expected_head_sha: "0".repeat(40),
          unstage_paths: ["docs/a.md"],
          restore_paths: ["docs/a.md"],
          cleanup_paths: [".chatgpt/tool-tests/generated.md"],
          dry_run: false
        }
      }
    });

    expect(parsed.error?.issues).toBeUndefined();
  });

  test("operations policy schema includes safe git operation defaults", () => {
    const parsed = RepoReaderConfigSchema.safeParse({
      repos: [{
        repo_id: "fixture",
        display_name: "Fixture",
        root: "/tmp/fixture",
        operations: {
          enabled: true,
          git_stage_enabled: true,
          git_commit_enabled: true,
          validation_enabled: true,
          max_paths_per_operation: 25
        }
      }],
      limits: {}
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.repos[0]?.operations).toMatchObject({
      enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      validation_enabled: true,
      max_paths_per_operation: 25
    });

    expect(parsed.data?.repos[0]?.operations).toMatchObject({
      cleanup_enabled: false,
      cleanup_allowed_globs: [
        ".chatgpt/tool-tests/**",
        ".chatgpt/backups/**",
        ".chatgpt/audits/**",
        ".chatgpt/backlog/**",
        ".chatgpt/codex-runs/**",
        "coverage/**",
        "dist/**",
        "test-results/**"
      ]
    });
    expect(RepoReaderConfigSchema.parse({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: "/tmp/fixture" }],
      limits: {}
    }).repos[0]?.operations).toEqual({
      enabled: false,
      git_stage_enabled: false,
      git_commit_enabled: false,
      max_paths_per_operation: 50,
      validation_enabled: false,
      validation_test_path_globs: [],
      validation_profiles: {},
      cleanup_enabled: false,
      cleanup_allowed_globs: [
        ".chatgpt/tool-tests/**",
        ".chatgpt/backups/**",
        ".chatgpt/audits/**",
        ".chatgpt/backlog/**",
        ".chatgpt/codex-runs/**",
        "coverage/**",
        "dist/**",
        "test-results/**"
      ]
    });
  });

  test("write policy schema exposes current defaults without legacy backup config", () => {
    const parsed = RepoReaderConfigSchema.safeParse({
      repos: [{
        repo_id: "fixture",
        display_name: "Fixture",
        root: "/tmp/fixture",
        writes: {
          enabled: true
        }
      }],
      limits: {}
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.repos[0]?.writes.max_bytes_per_write).toBe(1048576);

    const defaultWrites = RepoReaderConfigSchema.parse({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: "/tmp/fixture" }],
      limits: {}
    }).repos[0]?.writes;
    expect(defaultWrites?.max_bytes_per_write).toBe(1048576);
    expect(defaultWrites?.allowed_globs).toEqual([
      ".chatgpt/**",
      ".codex/**",
      "docs/**",
      "README.md",
      "CHANGELOG.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "CODE_OF_CONDUCT.md",
      "SUPPORT.md",
      "LICENSE",
      ".gitignore"
    ]);
    expect(defaultWrites?.allowed_globs).toContain(".gitignore");
    expect(defaultWrites).not.toHaveProperty("require_expected_sha256_for_overwrite");
    expect(defaultWrites).not.toHaveProperty("create_backup_on_overwrite");
    expect(defaultWrites).not.toHaveProperty("backup_dir");
    expect(defaultWrites?.denied_globs).toContain("**/node_modules/**");
    expect(defaultWrites?.denied_globs).toContain("**/dist/**");
    expect(defaultWrites?.denied_globs).toContain("**/.next/**");
    expect(defaultWrites?.denied_globs).toContain("**/coverage/**");
    expect(defaultWrites?.denied_globs).not.toContain("**/*secret*");
    expect(defaultWrites?.denied_globs).not.toContain("**/*credential*");
  });

  test("code intelligence config requires an explicit absolute executable and accepts no command arguments", () => {
    const valid = RepoReaderConfigSchema.safeParse({
      repos: [],
      limits: {},
      code_intelligence: {
        provider: "codebase_memory",
        executable: "/usr/local/bin/codebase-memory-mcp"
      }
    });
    expect(valid.success).toBe(true);
    expect(valid.data?.code_intelligence).toMatchObject({ query_timeout_ms: 3_000, index_timeout_ms: 1_800_000 });

    expect(RepoReaderConfigSchema.safeParse({
      repos: [],
      limits: {},
      code_intelligence: { provider: "codebase_memory", executable: "codebase-memory-mcp" }
    }).success).toBe(false);
    expect(RepoReaderConfigSchema.safeParse({
      repos: [],
      limits: {},
      code_intelligence: {
        provider: "codebase_memory",
        executable: "/usr/local/bin/codebase-memory-mcp",
        args: ["--unsafe"]
      }
    }).success).toBe(false);
    const indexTool = toolCatalog.find((tool) => tool.name === "repo_code_index");
    expect(indexTool?.inputSchema.safeParse({ repo_id: "fixture", action: "status" }).success).toBe(true);
    expect(indexTool?.inputSchema.safeParse({ repo_id: "fixture", action: "start", path: "/tmp/other" }).success).toBe(false);
    expect(indexTool?.description).toContain("explicitly ask the user");
  });

  test("code intelligence transport has no shell or client-controlled command surface", () => {
    const source = readFileSync("src/services/codebase-memory-client.ts", "utf8");
    expect(source).toContain("new StdioClientTransport");
    expect(source).toContain("args: []");
    expect(source).not.toMatch(/exec\s*\(|execSync\s*\(|shell\s*:\s*true/);
    expect(toolContracts.repo_code_index.input.keyof().options.sort()).toEqual(["action", "repo_id"]);
  });

  test("config example is a valid empty starter config", () => {
    const raw = readFileSync("config.example.json", "utf8");
    const example = JSON.parse(raw) as { repos?: unknown[]; limits?: Record<string, unknown> };
    const parsed = RepoReaderConfigSchema.safeParse(example);

    expect(parsed.success).toBe(true);
    expect(example.repos).toEqual([]);
    expect(example.limits).toEqual({
      max_files: 50,
      max_bytes_per_file: 128000,
      max_total_bytes: 750000
    });
    expect(raw).not.toContain("/absolute/path/to/repo");
  });

  test("repo_read_many advertises exclude globs and file content output", () => {
    const readMany = toolCatalog.find((tool) => tool.name === "repo_read_many");
    expect(readMany?.inputSchema.shape.exclude_globs).toBeDefined();
    expect(readMany?.inputSchema.safeParse({ repo_id: "fixture" }).success).toBe(false);
    expect(readMany?.inputSchema.safeParse({ repo_id: "fixture", paths: ["README.md"] }).success).toBe(true);
    expect(readMany?.inputSchema.safeParse({ repo_id: "fixture", include_globs: ["src/**/*.ts"] }).success).toBe(true);

    const outputSchema = readMany!.outputSchema;
    const parsed = outputSchema.safeParse({
      files: [{
        path: "README.md",
        size_bytes: 10,
        sha256: "abc",
        total_lines: 1,
        start_line: 1,
        end_line: 1,
        truncated: false,
        source_redacted: false,
        text: "hello",
        warnings: []
      }],
      skipped: [],
      matched_count: 1,
      returned_count: 1,
      truncated: false
    });
    expect(parsed.success).toBe(true);

    const missingFileFields = outputSchema.safeParse({
      files: [{ path: "README.md" }],
      skipped: [],
      matched_count: 1,
      returned_count: 1,
      truncated: false
    });
    expect(missingFileFields.success).toBe(false);
  });

  test("repo_git_diff advertises minimal first-call guidance", () => {
    const gitDiff = toolCatalog.find((tool) => tool.name === "repo_git_diff");

    expect(gitDiff?.description).toContain("Default first call should pass only repo_id");
    expect(gitDiff?.description).toContain("add filters only for a second pass");
    expect(schemaDescription(gitDiff!.inputSchema.shape.max_bytes)).toContain("Second-pass refinement");
    expect(schemaDescription(gitDiff!.inputSchema.shape.context_lines)).toContain("Omit on the first diff call");
  });

  test("every tool uses the central contract objects", () => {
    expect(toolCatalog.map((tool) => tool.name).sort()).toEqual(Object.keys(toolContracts).sort());

    for (const tool of toolCatalog) {
      const contract = toolContracts[tool.name];
      expect(tool.inputSchema).toBe(contract.input);
      expect(tool.outputSchema).toBe(contract.output);
    }
  });

  test("critical workflow surfaces have reviewable contract summaries", () => {
    expect(contractSummaries([
      "repo_git_review",
      "repo_write_stage_commit",
      "repo_write_recover",
      "repo_prepare_patchset",
      "repo_apply_patchset",
      "repo_rollback_patchset",
      "repo_validate"
    ])).toEqual([
      {
        name: "repo_git_review",
        mutating: false,
        inputKeys: ["detail", "max_files", "mode", "paths", "repo_id"],
        outputKeys: ["branch", "changed_paths", "clean", "delegation_gate", "detail", "diff_summary", "head_sha", "next_tool_payloads", "ok", "recommendation", "ship_readiness"]
      },
      {
        name: "repo_write_stage_commit",
        mutating: true,
        inputKeys: ["dry_run", "expected_head_sha", "message", "paths", "reason", "repo_id", "review_pathset_id"],
        outputKeys: ["clean_after", "commit_sha", "committed_paths", "dry_run", "head_after", "head_before", "ok", "remaining_changes", "review_pathset_id", "staged_paths", "warnings"]
      },
      {
        name: "repo_write_recover",
        mutating: true,
        inputKeys: ["cleanup_paths", "discard_paths", "dry_run", "expected_head_sha", "reason", "repo_id", "restore_paths", "unstage_paths"],
        outputKeys: ["clean_after", "deleted", "discarded", "dry_run", "head_sha", "ok", "remaining_changes", "restored_paths", "skipped", "unstaged_paths", "warnings"]
      },
      {
        name: "repo_prepare_patchset",
        mutating: true,
        inputKeys: ["base_head_sha", "files", "intent", "repo_id", "work_session_id"],
        outputKeys: ["affected_paths", "manifest", "manifest_path", "next_tool_payloads", "ok", "patchset_id", "warnings"]
      },
      {
        name: "repo_apply_patchset",
        mutating: true,
        inputKeys: ["dry_run", "expected_head_sha", "patchset_id", "repo_id"],
        outputKeys: ["changed_paths", "counts", "created_paths", "deleted_paths", "dry_run", "hunk_diagnostics", "modified_paths", "next_tool_payloads", "ok", "operation_id", "operation_receipt", "patchset_id", "renamed_paths", "rollback_hint", "warnings"]
      },
      {
        name: "repo_rollback_patchset",
        mutating: true,
        inputKeys: ["dry_run", "expected_head_sha", "patchset_id", "repo_id"],
        outputKeys: ["counts", "deleted_paths", "dry_run", "next_tool_payloads", "ok", "operation_id", "operation_receipt", "patchset_id", "restored_paths", "skipped", "warnings"]
      },
      {
        name: "repo_validate",
        mutating: true,
        inputKeys: ["dry_run", "profile", "repo_id", "test_paths", "timeout_ms"],
        outputKeys: ["commands", "counts", "dry_run", "focused", "ok", "profile", "repo_id", "status", "test_paths", "validation_artifact", "validation_id", "warnings"]
      }
    ]);
  });

  test("exposed tool surface shape stays stable", () => {
    expect(toolCatalog.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      annotations: tool.annotations,
      inputKeys: Object.keys(tool.inputSchema.shape).sort(),
      outputKeys: Object.keys(tool.outputSchema.shape).sort()
    }))).toEqual(expectedToolSurface);
  });

  test("legacy catalog, handler, and tool-name imports preserve their complete compatibility surface", () => {
    const legacyDefinitions: readonly ToolDefinition[] = toolCatalog;
    const legacyNames: ToolName[] = legacyDefinitions.map((tool) => tool.name);

    expect(legacyNames).toEqual(CANONICAL_TOOL_ORDER);
    expect(Object.keys(handlerExports).sort()).toEqual([
      "agentRunsHandler",
      "applyPatchsetHandler",
      "changePlanHandler",
      "cleanupPathsHandler",
      "codeIndexHandler",
      "codexReviewHandler",
      "contextMapHandler",
      "currentWorkSessionHandler",
      "decisionMemoryHandler",
      "failureDiagnoseHandler",
      "fetchFileHandler",
      "gitDiffHandler",
      "gitRestorePathsHandler",
      "gitReviewHandler",
      "gitStatusHandler",
      "lastWriteHandler",
      "listRootsHandler",
      "operationLedgerHandler",
      "policyExplainHandler",
      "prepareCodexTaskHandler",
      "preparePatchsetHandler",
      "projectBriefHandler",
      "readManyHandler",
      "reviewPatchsetHandler",
      "rollbackPatchsetHandler",
      "searchHandler",
      "semanticReviewHandler",
      "shipReviewHandler",
      "startWorkSessionHandler",
      "symbolContextHandler",
      "taskInventoryHandler",
      "treeHandler",
      "updateWorkSessionHandler",
      "validateHandler",
      "writeAgentReplyHandler",
      "writeChangesHandler",
      "writeCodexReviewHandler",
      "writeCodexTaskHandler",
      "writeCommitHandler",
      "writeFileHandler",
      "writeHandoffHandler",
      "writeIntegrationReviewHandler",
      "writeRecoverHandler",
      "writeStageCommitHandler",
      "writeStageHandler",
      "writeUnstageHandler"
    ]);
    for (const handler of Object.values(handlerExports)) expect(handler).toBeTypeOf("function");
  });

  test("legacy catalog and handler imports are thin compatibility barrels", () => {
    const catalogSource = readFileSync("src/tools/catalog.ts", "utf8");
    const handlerSource = readFileSync("src/tools/handlers.ts", "utf8");

    expect(catalogSource).toContain("toolRegistry as toolCatalog");
    expect(catalogSource).not.toContain("name: \"repo_");
    expect(handlerSource).toContain("./handlers/developer.js");
    expect(handlerSource).toContain("./handlers/delegation.js");
    expect(handlerSource).toContain("./handlers/patchsets.js");
    expect(handlerSource).not.toMatch(/new\s+\w+Service\s*\(/);
    expect(handlerSource.split(/\r?\n/).filter(Boolean).length).toBeLessThanOrEqual(10);
  });

  test("catalog does not define inline zod schemas", () => {
    const source = readFileSync("src/tools/catalog.ts", "utf8");

    expect(source).not.toMatch(/\binputSchema:\s*{/);
    expect(source).not.toMatch(/\boutputSchema:\s*{/);
    expect(source).not.toMatch(/\bz\.(object|string|number|boolean|array|enum|record|union|literal)\s*\(/);
    expect(source).not.toMatch(/\.shape\b/);
  });
});

function contractSummaries(names: string[]) {
  return names.map((name) => {
    const tool = toolCatalog.find((candidate) => candidate.name === name);
    expect(tool, `${name} should exist`).toBeDefined();
    return {
      name,
      mutating: tool!.annotations.readOnlyHint === false,
      inputKeys: Object.keys(tool!.inputSchema.shape).sort(),
      outputKeys: Object.keys(tool!.outputSchema.shape).sort()
    };
  });
}
