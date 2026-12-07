import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { CONFIG_FILENAME, parseConfigYaml } from "./config.js";
import { detectParentProject, inspectParentDir, scanRulesInDir } from "./scanner.js";
import { isMemoryReady } from "./templates.js";

/**
 * Builds a lean runtime prompt section for Pi's `before_agent_start` hook.
 * - Active memory CLI bindings (when memory is ready)
 * - Active `.pi/rules/*.md` triggers from current directory, plus parent project's
 *   `.pi/rules/*.md` (resolved to relative paths from `cwd`, with child overriding parent)
 *   when `project.parent` is configured.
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

  // Merge child rules with parent rules (child overrides parent by rule name).
  const mergedRules = new Map<string, { trigger: string; path: string; inherited: boolean }>();

  const parentSetting = config.project.parent;
  if (typeof parentSetting === "string" && parentSetting.trim()) {
    const parentInfo =
      parentSetting === "auto"
        ? detectParentProject(cwd)
        : inspectParentDir(cwd, resolve(cwd, parentSetting));
    if (parentInfo) {
      const parentRules = scanRulesInDir(parentInfo.absPath);
      for (const rule of parentRules) {
        const absRulePath = join(parentInfo.absPath, rule.path);
        const relFromCwd = relative(resolve(cwd), absRulePath).split("\\").join("/");
        const trigger = (rule.trigger || rule.title || rule.name)
          .replace(/^当\s*/, "")
          .replace(/\s*时$/, "");
        mergedRules.set(rule.name, { trigger, path: relFromCwd, inherited: true });
      }
    }
  }

  const childRules = scanRulesInDir(cwd);
  for (const rule of childRules) {
    const trigger = (rule.trigger || rule.title || rule.name)
      .replace(/^当\s*/, "")
      .replace(/\s*时$/, "");
    mergedRules.set(rule.name, { trigger, path: rule.path, inherited: false });
  }

  if (mergedRules.size > 0) {
    lines.push("Active project rules (read the matching file before editing):");
    for (const [name, rule] of [...mergedRules.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const suffix = rule.inherited ? " (inherited from parent project)" : "";
      lines.push(`- When ${rule.trigger}: read \`${rule.path}\`${suffix}`);
    }
  }

  if (lines.length === 0) return undefined;
  return lines.join("\n");
}
