import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAIN_SYSTEM_PROMPT } from "./prompt.js";
import { PERMISSION_PROMPTS } from "./internal/shared/agent-permission-prompts.js";

export const systemPromptDefaults = { main: MAIN_SYSTEM_PROMPT, ...PERMISSION_PROMPTS };
export type PromptRole = keyof typeof systemPromptDefaults;

let runtimeDirectory: string | undefined;

export function configureGlobalSystemPrompt(directory: string) {
  runtimeDirectory = directory;
}

export function readGlobalSystemPrompt(directory: string, role?: PromptRole): string {
  try {
    return readFileSync(path.join(directory, role ? `system-prompt-${role}.txt` : "global-system-prompt.txt"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return role ? systemPromptDefaults[role] : "";
    throw error;
  }
}

export function runtimeSystemPrompt(role: PromptRole) {
  return runtimeDirectory ? readGlobalSystemPrompt(runtimeDirectory, role) : systemPromptDefaults[role];
}

export async function saveGlobalSystemPrompt(directory: string, text: string, role?: PromptRole) {
  const target = path.join(directory, role ? `system-prompt-${role}.txt` : "global-system-prompt.txt");
  if (role && text === systemPromptDefaults[role]) {
    await rm(target, { force: true });
    return;
  }
  const temporary = target + "." + randomUUID();
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function withGlobalSystemPrompt(prompt: string): string {
  const global = runtimeDirectory && readGlobalSystemPrompt(runtimeDirectory);
  return global ? `ScienceEvolve 全局系统规则：\n${global}\n\n${prompt}` : prompt;
}
