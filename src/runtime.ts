import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILENAME, parseConfigYaml } from "./config.js";
import { scanRepository } from "./scanner.js";
import { isMemoryReady } from "./templates.js";

/**
 * Builds a concise runtime prompt section from `.agents-env.yaml` and `.pi/rules/*.md`
 * so Pi automatically enforces project config, memory bindings, and rule triggers
 * on every turn instead of relying on the model remembering to open `.agents-env.yaml`.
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

  const lines: string[] = [
    `Project: ${config.project.name} (id: ${config.project.id})`,
  ];
  if (config.project.goal) {
    lines.push(`Goal: ${config.project.goal}`);
  }

  const repoDocs = (config.knowledge?.sources ?? []).filter(
    (s) => s.type !== "repo_doc" || (s.path && existsSync(join(cwd, s.path))),
  );
  if (repoDocs.length > 0) {
    lines.push(
      `Knowledge sources: ${repoDocs.map((s) => s.path ?? s.url ?? s.type).join(", ")}`,
    );
  }

  if (isMemoryReady(config)) {
    const cli = process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN?.trim() || "basic-memory";
    const memParts: string[] = [];
    if (config.memory?.write_store) {
      memParts.push(`write=${config.memory.write_store}`);
    }
    if (config.memory?.read_only_stores?.length) {
      memParts.push(`read_only=[${config.memory.read_only_stores.join(", ")}]`);
    }
    lines.push(`Memory (active, adapter=${config.memory?.adapter ?? "basic-memory"}): ${memParts.join("; ")}`);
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

  return lines.join("\n");
}
