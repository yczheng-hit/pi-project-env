import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILENAME, parseConfigYaml } from "./config.js";
import { scanRepository } from "./scanner.js";
import { isMemoryReady } from "./templates.js";

/**
 * Builds a lean runtime prompt section for Pi's `before_agent_start` hook.
 * Since `AGENTS.md` (including Project Goal and Knowledge Sources) is already
 * loaded natively by Pi, this hook only injects active runtime bindings that
 * need operational enforcement: active memory CLI bindings and `.pi/rules/` triggers.
 */
export function buildRuntimePromptSection(cwd: string): string | undefined {
  const configPath = join(cwd, CONFIG_FILENAME);
  if (!existsSync(configPath)) return undefined;

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    return undefined;
  }

  const config = parseConfigYaml(raw);
  if (!config || !config.project) return undefined;

  const lines: string[] = [];

  if (isMemoryReady(config)) {
    const cli = process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN?.trim() || "basic-memory";
    const memParts: string[] = [];
    if (config.memory?.write_store) {
      memParts.push(`write=${config.memory.write_store}`);
    }
    if (config.memory?.read_only_stores?.length) {
      memParts.push(`read_only=[${config.memory.read_only_stores.join(", ")}]`);
    }
    lines.push(
      `Active memory (${config.memory?.adapter ?? "basic-memory"}): ${memParts.join("; ")}`,
    );
    lines.push(
      `Memory CLI: use \`${cli} tool search "<query>" --project "<store>" --local --json\` to query${
        config.memory?.write_store
          ? `, and \`${cli} tool write --title "<title>" --project "${config.memory.write_store}" --local\` to record decisions`
          : ""
      }. Never write to read-only stores.`,
    );
  }

  const snapshot = scanRepository(cwd);
  if (snapshot.existingRules.length > 0) {
    lines.push("Active project rules (read the matching file before editing):");
    for (const rule of snapshot.existingRules) {
      const trigger = (rule.trigger || rule.title || rule.name)
        .replace(/^当\s*/, "")
        .replace(/\s*时$/, "");
      lines.push(`- When ${trigger}: read \`${rule.path}\``);
    }
  }

  if (lines.length === 0) return undefined;
  return lines.join("\n");
}
