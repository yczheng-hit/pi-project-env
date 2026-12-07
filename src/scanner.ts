import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { CONFIG_FILENAME, parseConfigYaml } from "./config.js";
import type { ParentProjectInfo, RepoSnapshot } from "./types.js";

export const TEMPLATE_MARKER_PREFIX = "<!-- project-env:template";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  ".next",
  ".pi",
]);

function readFileSafe(filePath: string, maxBytes = 16_384): string | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return undefined;
    return readFileSync(filePath, "utf8").slice(0, maxBytes);
  } catch {
    return undefined;
  }
}

function detectGitRemote(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function listDocFiles(cwd: string): string[] {
  const found: string[] = [];
  let topEntries: string[] = [];
  try {
    topEntries = readdirSync(cwd);
  } catch {
    return found;
  }

  for (const entry of topEntries) {
    if (entry.startsWith(".") || IGNORED_DIRS.has(entry)) continue;
    const full = join(cwd, entry);
    try {
      const st = statSync(full);
      if (st.isFile() && /\.(md|mdx|rst|txt)$/i.test(entry) && entry !== "AGENTS.md") {
        found.push(entry);
      }
    } catch {
      // ignore
    }
  }

  for (const docDir of ["docs", "doc", "documentation"]) {
    const dirPath = join(cwd, docDir);
    if (!existsSync(dirPath)) continue;
    try {
      if (!statSync(dirPath).isDirectory()) continue;
      walkDocs(cwd, dirPath, found, 0);
    } catch {
      // ignore
    }
  }

  return found.sort();
}

function walkDocs(root: string, dir: string, out: string[], depth: number): void {
  if (depth > 3 || out.length >= 40) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(".") || IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        walkDocs(root, full, out, depth + 1);
      } else if (st.isFile() && /\.(md|mdx|rst|txt)$/i.test(entry)) {
        out.push(relative(root, full).split("\\").join("/"));
      }
    } catch {
      // ignore
    }
  }
}

function detectStack(cwd: string): { stack: string[]; manifestSummary?: string } {
  const stack: string[] = [];
  const snippets: string[] = [];

  const pkgRaw = readFileSafe(join(cwd, "package.json"), 4096);
  if (pkgRaw) {
    stack.push("Node.js/TypeScript");
    try {
      const pkg = JSON.parse(pkgRaw) as { name?: string; description?: string; scripts?: Record<string, string> };
      snippets.push(
        `package.json: name=${pkg.name ?? ""}, description=${pkg.description ?? ""}, scripts=${Object.keys(pkg.scripts ?? {}).join(",")}`,
      );
    } catch {
      // ignore
    }
  }

  const pyprojectRaw = readFileSafe(join(cwd, "pyproject.toml"), 4096);
  if (pyprojectRaw) {
    stack.push("Python");
    snippets.push(`pyproject.toml:\n${pyprojectRaw.slice(0, 800)}`);
  } else if (existsSync(join(cwd, "requirements.txt")) || existsSync(join(cwd, "setup.py"))) {
    stack.push("Python");
  }

  if (existsSync(join(cwd, "go.mod"))) {
    stack.push("Go");
    const goMod = readFileSafe(join(cwd, "go.mod"), 1024);
    if (goMod) snippets.push(`go.mod:\n${goMod.slice(0, 400)}`);
  }

  if (existsSync(join(cwd, "Cargo.toml"))) {
    stack.push("Rust");
  }

  if (existsSync(join(cwd, "pom.xml")) || existsSync(join(cwd, "build.gradle"))) {
    stack.push("Java");
  }

  return {
    stack,
    manifestSummary: snippets.length > 0 ? snippets.join("\n\n") : undefined,
  };
}

export function parseExistingProjectGoal(agentsMd?: string, existingConfig?: Record<string, unknown>): string {
  if (agentsMd) {
    const match = agentsMd.match(
      /##\s+项目目标\s*\n([\s\S]*?)(?=\n##\s+|\n<!--\s*project-env:end\s*-->|$)/,
    );
    if (match) {
      const text = match[1].trim();
      if (text && text !== "（暂未设置）") {
        return text;
      }
      return "";
    }
  }
  // Backward compatibility: migrate legacy project.goal from .agents-env.yaml if AGENTS.md lacks it.
  const proj = existingConfig?.project as Record<string, unknown> | undefined;
  if (proj && typeof proj.goal === "string" && proj.goal.trim()) {
    return proj.goal.trim();
  }
  return "";
}

function parseExistingRequirements(agentsMd?: string): string[] {
  if (!agentsMd) return [];
  const match = agentsMd.match(/##\s+项目专属要求\s*\n([\s\S]*?)(?=\n##\s+|\n<!--\s*project-env:end\s*-->|$)/);
  if (!match) return [];
  return match[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter((line) => line.length > 0 && !line.startsWith("项目目标以 `.agents-env.yaml`"));
}

function parseFrontmatterField(content: string, field: string): string | undefined {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!fmMatch) return undefined;
  const line = fmMatch[1]
    .split("\n")
    .find((l) => l.trim().startsWith(`${field}:`));
  if (!line) return undefined;
  return line
    .slice(line.indexOf(":") + 1)
    .trim()
    .replace(/^["']|["']$/g, "");
}

function scanExistingSkills(cwd: string): RepoSnapshot["existingSkills"] {
  const skillsDir = join(cwd, ".pi", "skills");
  if (!existsSync(skillsDir)) return [];
  const results: RepoSnapshot["existingSkills"] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(skillsDir);
  } catch {
    return results;
  }
  for (const name of entries.sort()) {
    const skillFile = join(skillsDir, name, "SKILL.md");
    const content = readFileSafe(skillFile, 8192);
    if (content === undefined) continue;
    const summary = parseFrontmatterField(content, "description");
    results.push({
      name,
      path: `.pi/skills/${name}/SKILL.md`,
      isTemplate: content.includes(TEMPLATE_MARKER_PREFIX),
      summary,
    });
  }
  return results;
}

export function scanRulesInDir(dir: string): RepoSnapshot["existingRules"] {
  const rulesDir = join(dir, ".pi", "rules");
  if (!existsSync(rulesDir)) return [];
  const results: RepoSnapshot["existingRules"] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(rulesDir);
  } catch {
    return results;
  }
  for (const file of entries.sort()) {
    if (!file.endsWith(".md")) continue;
    const full = join(rulesDir, file);
    const content = readFileSafe(full, 8192);
    if (content === undefined) continue;
    const name = file.replace(/\.md$/, "");
    const titleMatch = content.match(/^#\s+(.+)$/m);
    const triggerMatch = content.match(/^-\s*触发条件[:：]\s*(.+)$/m);
    results.push({
      name,
      path: `.pi/rules/${file}`,
      isTemplate: content.includes(TEMPLATE_MARKER_PREFIX),
      title: titleMatch?.[1]?.trim(),
      trigger: triggerMatch?.[1]?.trim(),
    });
  }
  return results;
}

const WORKSPACE_ROOT_MARKERS = ["pnpm-workspace.yaml", "turbo.json", "nx.json", "lerna.json"];

export function inspectParentDir(cwd: string, candidateDir: string): ParentProjectInfo | undefined {
  const absCwd = resolve(cwd);
  const absCandidate = resolve(candidateDir);
  if (absCandidate === absCwd || !existsSync(absCandidate)) return undefined;
  try {
    if (!statSync(absCandidate).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  const configRaw = readFileSafe(join(absCandidate, CONFIG_FILENAME), 65_536);
  const config = configRaw ? parseConfigYaml(configRaw) : undefined;
  const hasConfig = Boolean(config);
  const hasAgentsMd = existsSync(join(absCandidate, "AGENTS.md"));
  const rulesDirPath = join(absCandidate, ".pi", "rules");
  let hasRulesDir = false;
  if (existsSync(rulesDirPath)) {
    try {
      hasRulesDir = statSync(rulesDirPath).isDirectory();
    } catch {
      hasRulesDir = false;
    }
  }

  const relPath = relative(absCwd, absCandidate).split("\\").join("/") || ".";
  return {
    relativePath: relPath,
    absPath: absCandidate,
    hasConfig,
    hasAgentsMd,
    hasRulesDir,
    config,
  };
}

/**
 * Walks up ancestor directories from `cwd` to locate the nearest parent project.
 * Priority: `.agents-env.yaml` > `AGENTS.md` > `.git` or workspace root.
 * Stops at the git root (or home directory / max 6 levels) so it never escapes the repo boundary.
 */
export function detectParentProject(cwd: string): ParentProjectInfo | undefined {
  const absCwd = resolve(cwd);
  const home = resolve(homedir());
  let current = dirname(absCwd);
  let bestAgents: ParentProjectInfo | undefined;
  let bestRoot: ParentProjectInfo | undefined;

  for (let depth = 0; depth < 6; depth++) {
    if (!current || current === absCwd) break;

    const info = inspectParentDir(absCwd, current);
    if (info) {
      if (info.hasConfig) {
        return info;
      }
      if (!bestAgents && info.hasAgentsMd) {
        bestAgents = info;
      }
      const isGitRoot = existsSync(join(current, ".git"));
      const isWorkspaceRoot = WORKSPACE_ROOT_MARKERS.some((m) => existsSync(join(current, m)));
      if (!bestRoot && (isGitRoot || isWorkspaceRoot)) {
        bestRoot = info;
      }
      if (isGitRoot) {
        break;
      }
    }

    if (current === home) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return bestAgents ?? bestRoot;
}

export function scanRepository(cwd: string): RepoSnapshot {
  const configPath = join(cwd, CONFIG_FILENAME);
  const existingConfigRaw = readFileSafe(configPath, 65_536);
  const existingConfig = existingConfigRaw ? parseConfigYaml(existingConfigRaw) : undefined;
  const existingAgentsMd = readFileSafe(join(cwd, "AGENTS.md"), 65_536);

  const docs = listDocFiles(cwd);
  const readmeFile = docs.find((d) => /^readme(\.[a-z0-9]+)?$/i.test(d));
  const readmeExcerpt = readmeFile ? readFileSafe(join(cwd, readmeFile), 3000) : undefined;
  const { stack, manifestSummary } = detectStack(cwd);

  let topVisibleEntries: string[] = [];
  try {
    topVisibleEntries = readdirSync(cwd).filter((e) => e !== ".git");
  } catch {
    topVisibleEntries = [];
  }

  return {
    cwd,
    isInitialized: Boolean(existingConfig),
    isEmptyRepo: topVisibleEntries.length === 0,
    dirName: basename(cwd),
    gitRemote: detectGitRemote(cwd),
    detectedParent: detectParentProject(cwd),
    existingConfig,
    existingConfigRaw,
    existingAgentsMd,
    existingProjectGoal: parseExistingProjectGoal(existingAgentsMd, existingConfig),
    existingAgentsRequirements: parseExistingRequirements(existingAgentsMd),
    existingSkills: scanExistingSkills(cwd),
    existingRules: scanRulesInDir(cwd),
    docs,
    readmeExcerpt,
    detectedStack: stack,
    manifestSummary,
  };
}
