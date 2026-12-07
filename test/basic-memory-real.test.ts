import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveMemoryStoreName } from "../src/config.js";
import { BasicMemoryAdapter } from "../src/memory/adapter.js";
import type { ModelCompleter } from "../src/planner.js";
import { runProjectEnv } from "../src/runner.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveRealBasicMemoryCommand(): { binary: string; baseArgs?: string[] } | undefined {
  if (process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN) {
    return { binary: process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN };
  }
  for (const candidate of ["basic-memory", "bm"]) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 5000 });
      return { binary: candidate };
    } catch {
      // try next
    }
  }
  try {
    execFileSync("uvx", ["--offline", "--from", "basic-memory", "basic-memory", "--version"], {
      stdio: "ignore",
      timeout: 15_000,
    });
    return {
      binary: "uvx",
      baseArgs: ["--offline", "--from", "basic-memory", "basic-memory"],
    };
  } catch {
    return undefined;
  }
}

function staticCompleter(planObj: Record<string, unknown>): ModelCompleter {
  return {
    async complete() {
      return JSON.stringify(planObj);
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const realCmd = resolveRealBasicMemoryCommand();

describe.skipIf(!realCmd)("BasicMemoryAdapter REAL Basic Memory 1.1+ backend E2E", () => {
  it(
    "creates, lists, verifies ownership, recovers from local write interruption, binds read-only store, and disables without deleting backend data",
    async () => {
      const isoHome = makeTempDir("bm-real-home-");
      const repoDir = makeTempDir("bm-real-repo-");
      writeFileSync(join(repoDir, "README.md"), "# Order Service\n", "utf8");

      const realHome = homedir();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: isoHome,
        UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(realHome, ".cache", "uv"),
        UV_PYTHON_INSTALL_DIR:
          process.env.UV_PYTHON_INSTALL_DIR ?? join(realHome, ".local", "share", "uv", "python"),
        UV_TOOL_DIR: process.env.UV_TOOL_DIR ?? join(realHome, ".local", "share", "uv", "tools"),
      };
      const adapter = new BasicMemoryAdapter({
        binary: realCmd!.binary,
        baseArgs: realCmd!.baseArgs,
        baseDir: join(isoHome, "stores"),
        env,
        timeoutMs: 30_000,
      });

      // 1. Real health check
      const avail = await adapter.isAvailable();
      expect(avail.ok).toBe(true);

      // Seed an existing shared team store on the real Basic Memory backend
      await adapter.createStore({
        name: "team-shared",
        projectId: "team-org",
        projectName: "team-shared",
      });

      // 2. Run /project-env to create project store + bind real team-shared read-only store
      const init = await runProjectEnv({
        cwd: repoDir,
        userGoal: "为订单服务建立开发环境，创建项目记忆库，并接入 team-shared 供只读查询",
        adapter,
        completer: staticCompleter({
          operation_summary: "初始化订单服务环境并创建项目记忆库",
          project: { name: "order-service", goal_action: "set", goal: "电商订单履约服务" },
          knowledge: { action: "set", sources: [{ type: "repo_doc", path: "README.md" }] },
          memory: { intent: "create", read_only_stores: ["team-shared"] },
          skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
          rules: { add_or_update: [], remove: [] },
          project_requirements: { action: "set", items: [] },
        }),
      });

      const expectedStore = deriveMemoryStoreName(init.config.project.id);
      expect(init.config.memory?.status).toBe("ready");
      expect(init.config.memory?.write_store).toBe(expectedStore);
      expect(init.config.memory?.read_only_stores).toEqual(["team-shared"]);

      // Verify real Basic Memory backend actually has the project with matching ownerProjectId
      const backendStore = await adapter.getStore(expectedStore);
      expect(backendStore).toBeDefined();
      expect(backendStore?.ownerProjectId).toBe(init.config.project.id);

      // Verify generated memory-workflow Skill binds real executable commands
      const memSkillPath = join(repoDir, ".pi/skills/memory-workflow/SKILL.md");
      expect(existsSync(memSkillPath)).toBe(true);
      const memSkill = readFileSync(memSkillPath, "utf8");
      expect(memSkill).toContain(`--project "${expectedStore}"`);
      expect(memSkill).toContain(`--project "team-shared"`);

      // 3. Simulate interrupted local write (delete .agents-env.yaml) -> retry must find store by project.id & reuse it
      unlinkSync(join(repoDir, ".agents-env.yaml"));
      const recovered = await runProjectEnv({
        cwd: repoDir,
        userGoal: "重试创建项目记忆库并接入 team-shared",
        adapter,
        completer: staticCompleter({
          operation_summary: "重试恢复项目记忆库绑定",
          project: { name: "order-service", goal_action: "set", goal: "电商订单履约服务" },
          knowledge: { action: "set", sources: [{ type: "repo_doc", path: "README.md" }] },
          memory: { intent: "create", read_only_stores: ["team-shared"] },
          skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
          rules: { add_or_update: [], remove: [] },
          project_requirements: { action: "set", items: [] },
        }),
      });
      expect(recovered.config.memory?.status).toBe("ready");
      expect(recovered.config.memory?.write_store).toBe(expectedStore);
      expect(recovered.memorySummary).toContain("按 project.id 识别并复用");

      // 4. Disable memory on update -> removes local memory-workflow Skill but preserves real backend store!
      const disabled = await runProjectEnv({
        cwd: repoDir,
        userGoal: "暂时不用记忆库",
        adapter,
        completer: staticCompleter({
          operation_summary: "禁用本项目记忆库",
          project: { goal_action: "keep" },
          knowledge: { action: "keep", sources: [] },
          memory: { intent: "disable" },
          skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
          rules: { add_or_update: [], remove: [] },
          project_requirements: { action: "keep", items: [] },
        }),
      });
      expect(disabled.config.memory?.mode).toBe("disabled");
      expect(disabled.removed).toContain(".pi/skills/memory-workflow/SKILL.md");
      expect(existsSync(memSkillPath)).toBe(false);
      // Real backend store is untouched!
      expect((await adapter.getStore(expectedStore))?.name).toBe(expectedStore);
    },
    60_000,
  );
});
