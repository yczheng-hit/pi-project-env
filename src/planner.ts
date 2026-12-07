import { existsSync } from "node:fs";
import { join } from "node:path";
import { slugify } from "./config.js";
import type { EnvPlan, KnowledgeSource, RepoSnapshot, RuleSpec } from "./types.js";

export interface ModelCompleter {
  complete(systemPrompt: string, userPrompt: string): Promise<string>;
}

const BUILTIN_SKILL_IDS = new Set(["memory-workflow"]);

const SYSTEM_PROMPT = `你是 Pi Coding Agent 插件 /project-env 的环境规划助手。
你的职责是根据用户的自然语言目标、仓库现状快照和已有环境配置，输出一个严格符合 JSON 格式的结构化变更方案。

必须遵守以下核心原则：
1. 严格区分「项目目标 (AGENTS.md 中的 ## 项目目标)」和「本次操作 (operation_summary)」：
   - 当仓库已初始化（isInitialized=true）且已有 existing_env.project_goal 时，除非用户明确要求修改项目目标本身，否则 project.goal_action 必须为 "keep" 且 goal_explicitly_requested 为 false。例如“增加团队记忆库”、“增加一条 API 兼容性规则”属于配置变更，绝不能修改项目目标。
   - 首次初始化（isInitialized=false）时，如果用户只描述了环境需求而未说明项目做什么，优先从 README 或项目清单提炼一句简洁的项目目标；若缺少事实依据，设 goal_action="set", goal=""（允许留空，禁止编造）。
2. 知识来源必须基于真实存在的文件或用户输入：
   - type="repo_doc" 的 path 只能从仓库扫描到的 docs 列表中选取真实存在的路径，禁止虚构不存在的文档。
   - 若用户强调“优先使用仓库文档”或“只用仓库文档”，将相关真实文档加入 knowledge.sources。
3. 记忆库意图判定 (memory.intent)：
   - 用户明确说“不用”、“暂时不用”、“禁用”记忆库 -> "disable"。
   - 用户指定绑定已有记忆库（写库或只读共享库，且未要求新建项目库） -> "bind"，将明确提到的库名分别填入 write_store（如仅查共享库可省略 write_store）和 read_only_stores。
   - 用户要求“创建项目记忆库” -> "create"；如果同时提到接入某个团队/共享只读库供查询，把该库名填入 read_only_stores。
   - 用户未提及记忆库 -> "unspecified"。
4. Skills 与 Rules 选择（克制、零样板）：
   - 不要主动生成泛化的通用开发流程或文档列举 Skill；.pi/skills/ 允许为空。
   - memory-workflow 会在记忆库就绪时由插件自动管理；skills.enable 默认留空 []。
   - 仅在用户明确提出某项可复用的专属操作流程（如发布流程、数据迁移步骤）时，才在 skills.custom 中创建。
   - 若 memory.intent 为 "disable"，绝对不要在任何 custom skill、rules 或 project_requirements 中出现查询或写入记忆库的步骤。
   - 若用户要求新增某条规则（如“增加一条公共 API 兼容性规则”），在 rules.add_or_update 中生成结构化规则，id 使用简洁 kebab-case（如 "public-api-compatibility"），写清楚触发条件 (trigger) 和具体要求 (guidelines)。
   - 如果某条规则或要求在当前仓库中已经存在且本次目标并未要求修改它，请保持现状（不要为了换措辞而重复改写已有规则、目标或需求！）。
5. 幂等性（非常重要）：
   - 如果现有配置、项目目标、Skills、Rules 和项目要求已经完全满足用户本次输入的目标，请输出保持现状的方案：project.goal_action="keep"，knowledge.action="keep"，project_requirements.action="keep"，rules.add_or_update=[]，skills.custom=[]。
6. 子目录 / 子项目判定（仅在明确提及时启用）：
   - 仅当用户明确说明当前目录是“子目录”、“子项目”、“子模块”或归属于某个父项目（或已有 existing_env.config.project.parent）时，设 project.is_subproject = true；普通独立项目保持 false。
   - 若用户明确给出了父目录相对路径，填入 project.parent_path；否则留空，由插件自动探测相对路径（未探测到则记录 "auto"）。
   - 若用户同时明确要求查询/复用父项目记忆库且 repo.detectedParent.memory_write_store 存在，可将其加入 memory.read_only_stores 并设 memory.intent = "bind"；若用户未提及记忆库，保持 memory.intent = "unspecified"（保守不自动连接父库）。

仅输出一个合法 JSON 对象，不要包含额外解释文本，schema 如下：
{
  "operation_summary": "一句话概括本次操作",
  "project": {
    "name": "可选项目名称",
    "goal_action": "keep | set | clear",
    "goal": "当 goal_action=set 时提供，无依据可为空字符串",
    "goal_explicitly_requested": false,
    "is_subproject": false,
    "parent_path": "可选，仅用户显式指定父目录相对路径时填写"
  },
  "knowledge": {
    "action": "keep | set | merge",
    "sources": [
      { "type": "repo_doc", "path": "README.md", "description": "项目说明" }
    ]
  },
  "memory": {
    "intent": "unspecified | disable | bind | create",
    "write_store": "可选，明确指定时填写",
    "read_only_stores": ["可选只读库名"]
  },
  "skills": {
    "enable": [],
    "disable": [],
    "custom": []
  },
  "rules": {
    "add_or_update": [
      {
        "id": "rule-id",
        "title": "规则标题",
        "trigger": "修改公共接口或导出符号",
        "summary": "一句话摘要",
        "guidelines": ["具体要求 1", "具体要求 2"]
      }
    ],
    "remove": []
  },
  "project_requirements": {
    "action": "keep | merge | set",
    "items": []
  }
}`;

export function buildPlannerUserPrompt(userGoal: string, snapshot: RepoSnapshot): string {
  const contextPayload = {
    user_input: userGoal,
    repo: {
      dirName: snapshot.dirName,
      isInitialized: snapshot.isInitialized,
      isEmptyRepo: snapshot.isEmptyRepo,
      detectedStack: snapshot.detectedStack,
      docs: snapshot.docs,
      readmeExcerpt: snapshot.readmeExcerpt?.slice(0, 1500),
      manifestSummary: snapshot.manifestSummary?.slice(0, 1000),
      detectedParent: snapshot.detectedParent
        ? {
            relativePath: snapshot.detectedParent.relativePath,
            hasConfig: snapshot.detectedParent.hasConfig,
            hasAgentsMd: snapshot.detectedParent.hasAgentsMd,
            hasRulesDir: snapshot.detectedParent.hasRulesDir,
            memory_write_store:
              snapshot.detectedParent.config?.memory?.status === "ready"
                ? snapshot.detectedParent.config.memory.write_store
                : undefined,
          }
        : null,
    },
    existing_env: {
      config: snapshot.existingConfig ?? null,
      project_goal: snapshot.existingProjectGoal,
      agents_requirements: snapshot.existingAgentsRequirements,
      skills: snapshot.existingSkills,
      rules: snapshot.existingRules,
    },
  };

  return `请根据以下上下文输出结构化 JSON 变更方案：\n\n${JSON.stringify(contextPayload, null, 2)}`;
}

export function extractJsonFromText(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("模型响应不包含可解析的 JSON 对象");
  }
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean);
}

function containsMemoryWords(text: string): boolean {
  return /记忆库|memory[\s_-]*(store|workflow|bank)|basic-memory/i.test(text);
}

/**
 * Validates and normalizes the LLM-produced plan with strict safety guards:
 * - Protects existing project goal (in AGENTS.md) on updates unless explicitly requested
 * - Verifies repo_doc paths actually exist on disk
 * - Strips memory skills/instructions when memory is disabled
 * - Deduplicates & normalizes rules/skills/requirements
 */
export function validateAndNormalizePlan(rawObj: unknown, snapshot: RepoSnapshot): EnvPlan {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    throw new Error("AI 变更方案不是有效的 JSON 对象");
  }
  const obj = rawObj as Record<string, unknown>;

  const operation_summary =
    typeof obj.operation_summary === "string" && obj.operation_summary.trim()
      ? obj.operation_summary.trim()
      : snapshot.isInitialized
        ? "更新项目 AI 开发环境"
        : "初始化项目 AI 开发环境";

  // 1. Project section + project goal protection
  const rawProj = (obj.project && typeof obj.project === "object" ? obj.project : {}) as Record<string, unknown>;
  const rawGoalAction = rawProj.goal_action;
  let goal_action: "keep" | "set" | "clear" =
    rawGoalAction === "set" || rawGoalAction === "clear" || rawGoalAction === "keep"
      ? rawGoalAction
      : snapshot.isInitialized
        ? "keep"
        : "set";
  const goal_explicitly_requested = rawProj.goal_explicitly_requested === true;
  let goal = typeof rawProj.goal === "string" ? rawProj.goal.trim() : undefined;

  if (snapshot.isInitialized && snapshot.existingProjectGoal && !goal_explicitly_requested) {
    goal_action = "keep";
    goal = undefined;
  }

  const projectName =
    typeof rawProj.name === "string" && rawProj.name.trim()
      ? rawProj.name.trim()
      : snapshot.existingConfig?.project?.name || snapshot.dirName;
  const is_subproject =
    typeof rawProj.is_subproject === "boolean"
      ? rawProj.is_subproject
      : Boolean(snapshot.existingConfig?.project?.parent);
  const parent_path =
    typeof rawProj.parent_path === "string" && rawProj.parent_path.trim()
      ? rawProj.parent_path.trim()
      : undefined;
  // 2. Knowledge section + path existence verification
  const rawKnowledge = (
    obj.knowledge && typeof obj.knowledge === "object" ? obj.knowledge : {}
  ) as Record<string, unknown>;
  const rawKAction = rawKnowledge.action;
  const kAction: "keep" | "set" | "merge" =
    rawKAction === "set" || rawKAction === "merge" || rawKAction === "keep"
      ? rawKAction
      : snapshot.isInitialized
        ? "keep"
        : "set";

  const rawSources = Array.isArray(rawKnowledge.sources) ? rawKnowledge.sources : [];
  const validSources: KnowledgeSource[] = [];
  for (const s of rawSources) {
    if (!s || typeof s !== "object") continue;
    const rec = s as Record<string, unknown>;
    const type = typeof rec.type === "string" && rec.type.trim() ? rec.type.trim() : "repo_doc";
    const path = typeof rec.path === "string" ? rec.path.trim().replace(/^\.\//, "") : undefined;
    const url = typeof rec.url === "string" ? rec.url.trim() : undefined;
    const description = typeof rec.description === "string" ? rec.description.trim() : undefined;

    if (type === "repo_doc") {
      if (!path || !existsSync(join(snapshot.cwd, path))) {
        continue; // Drop hallucinated / non-existent repo doc paths
      }
      validSources.push({ type, path, ...(description ? { description } : {}) });
    } else if (path || url) {
      validSources.push({
        type,
        ...(path ? { path } : {}),
        ...(url ? { url } : {}),
        ...(description ? { description } : {}),
      });
    }
  }

  // 3. Memory intent
  const rawMem = (obj.memory && typeof obj.memory === "object" ? obj.memory : {}) as Record<string, unknown>;
  const rawIntent = rawMem.intent;
  const memIntent: "unspecified" | "disable" | "bind" | "create" =
    rawIntent === "disable" ||
    rawIntent === "bind" ||
    rawIntent === "create" ||
    rawIntent === "unspecified"
      ? rawIntent
      : "unspecified";
  const write_store =
    typeof rawMem.write_store === "string" && rawMem.write_store.trim()
      ? rawMem.write_store.trim()
      : undefined;
  const read_only_stores = asStringArray(rawMem.read_only_stores);

  // 4. Skills
  const rawSkills = (obj.skills && typeof obj.skills === "object" ? obj.skills : {}) as Record<string, unknown>;
  const enableSet = new Set(
    asStringArray(rawSkills.enable).filter((id) => BUILTIN_SKILL_IDS.has(id)),
  );
  const disableSet = new Set(asStringArray(rawSkills.disable).map(slugify));

  // Guard: never enable memory-workflow when user disabled memory.
  if (memIntent === "disable") {
    enableSet.delete("memory-workflow");
    disableSet.add("memory-workflow");
  }

  const rawCustomSkills = Array.isArray(rawSkills.custom) ? rawSkills.custom : [];
  const customSkills = rawCustomSkills
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => {
      const name = typeof item.name === "string" ? slugify(item.name) : "";
      const description = typeof item.description === "string" ? item.description.trim() : "";
      const when_to_use = typeof item.when_to_use === "string" ? item.when_to_use.trim() : description;
      const steps = asStringArray(item.steps);
      return { name, description, when_to_use, steps };
    })
    .filter((s) => s.name && s.description)
    .filter((s) => {
      if (memIntent !== "disable") return true;
      return !containsMemoryWords(`${s.name} ${s.description} ${s.steps.join(" ")}`);
    });

  // 5. Rules
  const rawRules = (obj.rules && typeof obj.rules === "object" ? obj.rules : {}) as Record<string, unknown>;
  const rawAddRules = Array.isArray(rawRules.add_or_update) ? rawRules.add_or_update : [];
  const add_or_update: RuleSpec[] = [];
  for (const item of rawAddRules) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? slugify(rec.id) : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const trigger = typeof rec.trigger === "string" ? rec.trigger.trim() : "";
    const summary = typeof rec.summary === "string" ? rec.summary.trim() : title;
    const guidelines = asStringArray(rec.guidelines);
    if (!id || !title || !trigger) continue;
    if (memIntent === "disable" && containsMemoryWords(`${title} ${summary} ${guidelines.join(" ")}`)) {
      continue;
    }
    add_or_update.push({ id, title, trigger, summary, guidelines });
  }
  const removeRules = asStringArray(rawRules.remove).map(slugify);

  // 6. Project requirements
  const rawReqs = (
    obj.project_requirements && typeof obj.project_requirements === "object"
      ? obj.project_requirements
      : {}
  ) as Record<string, unknown>;
  const rawReqAction = rawReqs.action;
  const reqAction: "keep" | "merge" | "set" =
    rawReqAction === "keep" || rawReqAction === "merge" || rawReqAction === "set"
      ? rawReqAction
      : snapshot.isInitialized
        ? "keep"
        : "set";
  const reqItems = asStringArray(rawReqs.items).filter((item) =>
    memIntent === "disable" ? !containsMemoryWords(item) : true,
  );

  return {
    operation_summary,
    project: {
      name: projectName,
      goal_action,
      goal,
      goal_explicitly_requested,
      is_subproject,
      parent_path,
    },
    knowledge: {
      action: kAction,
      sources: validSources,
    },
    memory: {
      intent: memIntent,
      write_store,
      read_only_stores,
    },
    skills: {
      enable: [...enableSet],
      disable: [...disableSet],
      custom: customSkills,
    },
    rules: {
      add_or_update,
      remove: removeRules,
    },
    project_requirements: {
      action: reqAction,
      items: reqItems,
    },
  };
}

export async function generateEnvPlan(
  userGoal: string,
  snapshot: RepoSnapshot,
  completer: ModelCompleter,
): Promise<EnvPlan> {
  const userPrompt = buildPlannerUserPrompt(userGoal, snapshot);
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt =
      attempt === 0
        ? userPrompt
        : `${userPrompt}\n\n上次输出无法解析（${lastError?.message}），请只输出严格合法的单个 JSON 对象，不要附加任何 markdown 以外的说明文字。`;
    const rawText = await completer.complete(SYSTEM_PROMPT, prompt);
    try {
      const parsed = extractJsonFromText(rawText);
      return validateAndNormalizePlan(parsed, snapshot);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw new Error(`无法从模型生成有效的结构化环境变更方案：${lastError?.message}`);
}
