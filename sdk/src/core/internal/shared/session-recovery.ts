/**
 * Shared durable-session recovery guidance. A missing tool result is not
 * evidence that the tool never ran, so every resume/replacement path must
 * verify durable effects before it repeats a mutation.
 */
export function sessionRecoveryNote(reason?: string): string {
  return [
    "Session continuation safety: A missing tool response does not mean the operation did not run. Before repeating a write, append, computation, publication or other side effect, inspect previous calls and their durable results: accessible command output, files, logs, published artifacts, handoff, checkpoint, and Memory.md. Distinguish completed work and repeat only the unfinished part.",
    "If native-session history is unavailable, use accessible project evidence. If the result remains uncertain, identify the checked evidence and uncertain operation in the handoff so Main can decide.",
    reason ? `Recovery reason: ${reason}` : undefined
  ].filter((item): item is string => Boolean(item)).join("\n");
}
