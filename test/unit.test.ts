import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveMemoryStoreName,
  deriveProjectId,
  mergeAgentsEnvConfig,
  parseConfigYaml,
  serializeConfigYaml,
} from "../src/config.js";
import { createLineDiff, mergeAgentsMd } from "../src/files.js";
import { BasicMemoryAdapter } from "../src/memory/adapter.js";
import { validateAndNormalizePlan } from "../src/planner.js";
import { scanRepository } from "../src/scanner.js";
import { AGENTS_BEGIN_MARKER, AGENTS_END_MARKER } from "../src/templates.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "project-env-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("config & YAML merging", () => {
  it("preserves unrelated top-level and nested unknown fields on merge", () => {
    const existingRaw = `
schema_version: 1
project:
  id: order-svc-123456
  name: order-service
  goal: 处理电商订单生命周期
  team: commerce
custom_team_settings:
  reviewers:
    - alice
    - bob
knowledge:
  custom_flag: true
  sources:
    - type: repo_doc
      path: README.md
      description: 原有说明
      owner: docs-team
memory:
  mode: disabled
  status: disabled
  custom_meta: keep-me
`;
    const existing = parseConfigYaml(existingRaw)!;
    const merged = mergeAgentsEnvConfig({
      existing,
      projectId: "should-not-overwrite",
      projectName: "order-service",
      knowledgeAction: "set",
      knowledgeSources: [{ type: "repo_doc", path: "README.md", description: "换了措辞的新说明" }],
      memory: { mode: "disabled", status: "disabled", adapter: "basic-memory" },
    });

    // Legacy project.goal is stripped from YAML since AGENTS.md is now the single source of truth.
    expect("goal" in merged.project).toBe(false);

    expect(merged.project.id).toBe("order-svc-123456");
    expect(merged.project.team).toBe("commerce");
    expect(merged.custom_team_settings).toEqual({ reviewers: ["alice", "bob"] });
    expect(merged.knowledge?.custom_flag).toBe(true);
    // Existing source entry should be preserved without wording churn.
    expect(merged.knowledge?.sources?.[0]).toEqual({
      type: "repo_doc",
      path: "README.md",
      description: "原有说明",
      owner: "docs-team",
    });
    expect(merged.memory?.custom_meta).toBe("keep-me");

    const reparsed = parseConfigYaml(serializeConfigYaml(merged))!;
    expect(reparsed.custom_team_settings).toEqual({ reviewers: ["alice", "bob"] });
  });

  it("derives stable project id and suggested memory store name", () => {
    const id1 = deriveProjectId("/tmp/order-service", "https://github.com/org/order-service.git");
    const id2 = deriveProjectId("/tmp/order-service", "https://github.com/org/order-service.git");
    expect(id1).toBe(id2);
    expect(deriveMemoryStoreName(id1)).toBe(`proj-${id1}`);
  });
});

describe("AGENTS.md explicit marker merging & diff", () => {
  it("appends managed section to existing human AGENTS.md and updates only inside markers", () => {
    const human = "# My Custom Team Guide\n\nPlease never break production.\n";
    const blockV1 = `${AGENTS_BEGIN_MARKER}\n## Block V1\n${AGENTS_END_MARKER}`;
    const merged1 = mergeAgentsMd(human, blockV1);

    expect(merged1).toContain("# My Custom Team Guide");
    expect(merged1).toContain("Please never break production.");
    expect(merged1).toContain("## Block V1");

    // Add human notes below marker too, then update managed block.
    const withFooter = `${merged1}\n## Human Footer\nKeep this untouched.\n`;
    const blockV2 = `${AGENTS_BEGIN_MARKER}\n## Block V2\n${AGENTS_END_MARKER}`;
    const merged2 = mergeAgentsMd(withFooter, blockV2);

    expect(merged2).toContain("Please never break production.");
    expect(merged2).toContain("## Human Footer\nKeep this untouched.");
    expect(merged2).toContain("## Block V2");
    expect(merged2).not.toContain("## Block V1");
  });

  it("produces readable line diff for conflicts", () => {
    const diff = createLineDiff(".pi/rules/api.md", "line1\nold line\nline3", "line1\nnew line\nline3");
    expect(diff).toContain("--- current/.pi/rules/api.md");
    expect(diff).toContain("+++ incoming/.pi/rules/api.md");
    expect(diff).toContain("-old line");
    expect(diff).toContain("+new line");
  });
});

describe("planner validation guards", () => {
  it("protects existing project.goal on update when not explicitly requested and drops non-existent repo_doc paths", () => {
    const dir = makeTempRepo();
    writeFileSync(join(dir, "README.md"), "# Order Service\n", "utf8");
    writeFileSync(
      join(dir, "AGENTS.md"),
      `# AGENTS.md\n\n${AGENTS_BEGIN_MARKER}\n\n## 项目目标\n\n管理订单生命周期\n\n${AGENTS_END_MARKER}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, ".agents-env.yaml"),
      serializeConfigYaml({
        schema_version: 1,
        project: { id: "order-111111", name: "order" },
        memory: { mode: "disabled", status: "disabled" },
      }),
      "utf8",
    );

    const snapshot = scanRepository(dir);
    const plan = validateAndNormalizePlan(
      {
        operation_summary: "增加团队记忆库",
        project: {
          goal_action: "set",
          goal: "给订单服务增加团队记忆库",
          goal_explicitly_requested: false,
        },
        knowledge: {
          action: "set",
          sources: [
            { type: "repo_doc", path: "README.md" },
            { type: "repo_doc", path: "docs/does-not-exist.md" },
          ],
        },
        memory: { intent: "disable" },
        skills: { enable: ["dev-workflow", "memory-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: {
          action: "merge",
          items: ["查询记忆库记录", "保持单测通过"],
        },
      },
      snapshot,
    );

    // Goal must be protected on update.
    expect(plan.project.goal_action).toBe("keep");
    expect(plan.project.goal).toBeUndefined();
    // Non-existent repo doc must be dropped.
    expect(plan.knowledge.sources).toEqual([{ type: "repo_doc", path: "README.md" }]);
    // Memory workflow & memory requirements must be stripped when memory is disabled.
    expect(plan.skills.enable).not.toContain("memory-workflow");
    expect(plan.project_requirements.items).toEqual(["保持单测通过"]);
  });
});

describe("BasicMemoryAdapter unavailable failure path", () => {
  it("returns unavailable cleanly when CLI binary does not exist", async () => {
    const adapter = new BasicMemoryAdapter({ binary: "definitely-nonexistent-basic-memory-cli-xyz" });
    const avail = await adapter.isAvailable();
    expect(avail.ok).toBe(false);
    if (!avail.ok) {
      expect(avail.reason).toContain("Basic Memory CLI");
    }
  });
});
