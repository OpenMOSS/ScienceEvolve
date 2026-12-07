import { AGENT_PERMISSION_METADATA } from "./agent-permission-metadata.js";

const NATIVE_TOOL_POLICY = "Use available Harness native Shell, file, edit, search, background jobs, planning and internal subagents within this parent Workflow node; formal routing and receipts advance the outer Workflow. Load only Skills selected in this Agent's Workflow configuration. Use platform tools for all Git/PR operations, including inspection, staging, commit, push and conflict Git state; edit conflict contents with native tools. Before final Git delivery, validate and update useful durable Memory with native file tools; deliver one PR and update it for pre-merge corrections. finish_task records a receipt without editing Memory or making Git changes and leaves tools open until the native turn returns. Task return, Git delivery and gaps are separate; return available work and actual limitations if unfinished. Settle native child agents and internal goals before formal routing/completion. Record actual results and observe uncertain remote operations before repeating them. Stay within the assigned task, preserve evidence and protect credentials. Decide whether to wait for, stop or hand off background work; report real job identities and state. For a native process handed off beyond this Harness, register its isolated group with background_job when exposed and keep its leader alive until children finish. Registration enables monitoring and lifecycle control, not proof of experiment success.";

/** Scope is task guidance; native tools are not a filesystem security sandbox. */
export const PERMISSION_PROMPTS: Record<keyof typeof AGENT_PERMISSION_METADATA, string> = {
  workspace: `ScienceEvolve permission mode: workspace. Work in the assigned task worktree. ${NATIVE_TOOL_POLICY}`,
  compute: `ScienceEvolve permission mode: compute. Work in this project's registered worktrees. ${NATIVE_TOOL_POLICY}`,
  yolo: `ScienceEvolve permission mode: yolo. ${NATIVE_TOOL_POLICY}`
};
