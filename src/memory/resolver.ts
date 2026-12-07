import { deriveMemoryStoreName } from "../config.js";
import type { MemoryConfig, MemoryPolicy, UIHandler } from "../types.js";
import { MemoryAdapterError, type MemoryAdapter, type MemoryStoreInfo } from "./adapter.js";

export interface ResolveMemoryInput {
  isInitialized: boolean;
  projectId: string;
  projectName: string;
  defaultPolicy: MemoryPolicy;
  existing?: MemoryConfig;
  intent: "unspecified" | "disable" | "bind" | "create";
  requestedWriteStore?: string;
  requestedReadOnlyStores?: string[];
  adapter: MemoryAdapter;
  ui: UIHandler;
}

export interface ResolveMemoryResult {
  memory: MemoryConfig;
  summary: string;
  warnings: string[];
  pending: string[];
}

async function verifyStoresExist(
  adapter: MemoryAdapter,
  names: string[],
): Promise<{ ok: true; stores: MemoryStoreInfo[] } | { ok: false; missing: string[]; unavailable?: string }> {
  try {
    const all = await adapter.listStores();
    const byName = new Map(all.map((s) => [s.name, s]));
    const missing: string[] = [];
    const found: MemoryStoreInfo[] = [];
    for (const name of names) {
      const store = byName.get(name);
      if (!store) missing.push(name);
      else found.push(store);
    }
    if (missing.length > 0) {
      return { ok: false, missing };
    }
    return { ok: true, stores: found };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, missing: [], unavailable: msg };
  }
}

function dedupeNames(names?: string[]): string[] {
  if (!names) return [];
  return [...new Set(names.map((n) => n.trim()).filter(Boolean))];
}

/**
 * Resolves memory backend decisions across all 5 cases:
 * 1. Explicit disable (never deletes backend data)
 * 2. Bind existing store(s) (1 write + N read-only; never auto-creates missing store)
 * 3. Create project store (idempotent lookup by stable project.id; ownership conflict prompt)
 * 4. Unspecified (preserve on update; apply defaultPolicy on init; retry if previous create failed)
 * 5. Backend unavailable / failure (degrade gracefully, keep retryable mode + store name)
 */
export async function resolveMemory(input: ResolveMemoryInput): Promise<ResolveMemoryResult> {
  const warnings: string[] = [];
  const pending: string[] = [];
  const adapterName = input.adapter.name;
  const reqReadOnly = dedupeNames(input.requestedReadOnlyStores);
  const reqWrite = input.requestedWriteStore?.trim() || undefined;

  // Case 1: Explicit disable
  if (input.intent === "disable") {
    const wasBound = input.existing?.status === "ready" && input.existing.write_store;
    const summary = wasBound
      ? `记忆库已在本项目禁用（未删除后端数据：${input.existing?.write_store}）`
      : "记忆库已禁用（未创建后端库）";
    return {
      memory: {
        mode: "disabled",
        status: "disabled",
        adapter: adapterName,
      },
      summary,
      warnings,
      pending,
    };
  }

  // Case 4: Unspecified intent
  if (input.intent === "unspecified") {
    if (input.isInitialized && input.existing) {
      // If a previous create attempt failed/pending, retry via project.id lookup automatically.
      if (
        input.existing.mode === "create" &&
        (input.existing.status === "failed" || input.existing.status === "pending")
      ) {
        return resolveCreate({
          ...input,
          requestedWriteStore: input.existing.write_store,
          requestedReadOnlyStores: input.existing.read_only_stores,
        });
      }

      const preserved: MemoryConfig = { ...input.existing };
      const summary =
        preserved.status === "ready"
          ? `保留现有记忆库绑定（写库: ${preserved.write_store ?? "无"}${
              preserved.read_only_stores?.length
                ? `，只读库: ${preserved.read_only_stores.join(", ")}`
                : ""
            }）`
          : `保留现有记忆库状态（mode=${preserved.mode}, status=${preserved.status}）`;
      return { memory: preserved, summary, warnings, pending };
    }

    // Fresh init: follow configurable default policy
    if (input.defaultPolicy === "disabled") {
      return {
        memory: {
          mode: "disabled",
          status: "disabled",
          adapter: adapterName,
        },
        summary: "默认策略为 disabled，未启用记忆库",
        warnings,
        pending,
      };
    }

    // defaultPolicy === "create_project"
    return resolveCreate({
      ...input,
      requestedWriteStore: reqWrite,
      requestedReadOnlyStores: reqReadOnly,
    });
  }

  // Case 2: Bind existing store(s)
  if (input.intent === "bind") {
    const writeStore = reqWrite ?? (input.existing?.status === "ready" ? input.existing.write_store : undefined);
    const mergedReadOnly = dedupeNames([
      ...(input.existing?.read_only_stores ?? []),
      ...reqReadOnly,
    ]);
    const targets = dedupeNames([...(writeStore ? [writeStore] : []), ...mergedReadOnly]);

    if (targets.length === 0) {
      const msg = "请求绑定已有记忆库，但未指定具体库名。";
      warnings.push(msg);
      pending.push(msg);
      return {
        memory: {
          mode: "bind",
          status: "failed",
          adapter: adapterName,
          error: msg,
        },
        summary: msg,
        warnings,
        pending,
      };
    }

    const avail = await input.adapter.isAvailable();
    if (!avail.ok) {
      const msg = `记忆库后端不可用，无法验证已有库（${targets.join(", ")}）：${avail.reason}`;
      warnings.push(msg);
      pending.push(`待重试绑定记忆库：${targets.join(", ")}`);
      return {
        memory: {
          mode: "bind",
          status: "failed",
          adapter: adapterName,
          write_store: writeStore,
          read_only_stores: mergedReadOnly.length > 0 ? mergedReadOnly : undefined,
          error: avail.reason,
        },
        summary: msg,
        warnings,
        pending,
      };
    }

    const check = await verifyStoresExist(input.adapter, targets);
    if (!check.ok) {
      const msg = check.unavailable
        ? `查询记忆库失败：${check.unavailable}`
        : `指定的记忆库不存在（未自动创建）：${check.missing.join(", ")}`;
      warnings.push(msg);
      pending.push(msg);
      return {
        memory: {
          mode: "bind",
          status: "failed",
          adapter: adapterName,
          write_store: writeStore,
          read_only_stores: mergedReadOnly.length > 0 ? mergedReadOnly : undefined,
          error: msg,
        },
        summary: msg,
        warnings,
        pending,
      };
    }

    return {
      memory: {
        mode: "bind",
        status: "ready",
        adapter: adapterName,
        write_store: writeStore,
        read_only_stores: mergedReadOnly.length > 0 ? mergedReadOnly : undefined,
      },
      summary: `已验证并绑定记忆库（写库: ${writeStore ?? "无"}${
        mergedReadOnly.length > 0 ? `，只读库: ${mergedReadOnly.join(", ")}` : ""
      }）`,
      warnings,
      pending,
    };
  }

  // Case 3: Create project store (optionally plus read-only shared stores)
  return resolveCreate({
    ...input,
    requestedWriteStore: reqWrite,
    requestedReadOnlyStores: reqReadOnly,
  });
}

async function resolveCreate(input: ResolveMemoryInput): Promise<ResolveMemoryResult> {
  const warnings: string[] = [];
  const pending: string[] = [];
  const adapterName = input.adapter.name;
  const readOnlyStores = dedupeNames([
    ...(input.existing?.read_only_stores ?? []),
    ...(input.requestedReadOnlyStores ?? []),
  ]);
  const suggestedName =
    input.requestedWriteStore?.trim() ||
    input.existing?.write_store ||
    deriveMemoryStoreName(input.projectId);

  // If already confirmed & ready with the same store and no new read-only stores to validate,
  // verify it still exists via adapter if available, or reuse directly.
  const avail = await input.adapter.isAvailable();
  if (!avail.ok) {
    const msg = `记忆库后端不可用，已记录创建期望（库名: ${suggestedName}），其余环境照常生成：${avail.reason}`;
    warnings.push(msg);
    pending.push(`后端恢复后重新运行 /project-env 以创建或绑定记忆库 "${suggestedName}"`);
    return {
      memory: {
        mode: "create",
        status: "failed",
        adapter: adapterName,
        write_store: suggestedName,
        read_only_stores: readOnlyStores.length > 0 ? readOnlyStores : undefined,
        error: avail.reason,
      },
      summary: msg,
      warnings,
      pending,
    };
  }

  // Validate read-only stores first (never auto-create read-only dependency stores).
  let verifiedReadOnly: string[] = [];
  if (readOnlyStores.length > 0) {
    const roCheck = await verifyStoresExist(input.adapter, readOnlyStores);
    if (!roCheck.ok) {
      const msg = roCheck.unavailable
        ? `验证只读记忆库失败：${roCheck.unavailable}`
        : `指定的只读记忆库不存在（未自动创建）：${roCheck.missing.join(", ")}`;
      warnings.push(msg);
      pending.push(msg);
      // Keep only verified ones or fail read-only binding explicitly while still reporting clearly.
      const missingSet = new Set(roCheck.missing);
      verifiedReadOnly = readOnlyStores.filter((s) => !missingSet.has(s));
    } else {
      verifiedReadOnly = readOnlyStores;
    }
  }

  try {
    // Idempotent lookup by stable project.id first, then by suggested name.
    const allStores = await input.adapter.listStores();

    // 1. Already confirmed binding in existing config and still present on backend.
    if (
      input.existing?.status === "ready" &&
      input.existing.write_store &&
      (!input.requestedWriteStore || input.requestedWriteStore === input.existing.write_store)
    ) {
      const bound = allStores.find((s) => s.name === input.existing?.write_store);
      if (bound) {
        return {
          memory: {
            mode: "create",
            status: "ready",
            adapter: adapterName,
            write_store: bound.name,
            read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
          },
          summary: `复用已确认的项目记忆库：${bound.name}${
            verifiedReadOnly.length > 0 ? `（只读库: ${verifiedReadOnly.join(", ")}）` : ""
          }`,
          warnings,
          pending,
        };
      }
    }

    // 2. Match existing backend store owned by this stable project.id
    //    (covers retry after local write interruption as well as repeated runs).
    const ownedByProject = allStores.find((s) => s.ownerProjectId === input.projectId);
    if (ownedByProject && (!input.requestedWriteStore || input.requestedWriteStore === ownedByProject.name)) {
      return {
        memory: {
          mode: "create",
          status: "ready",
          adapter: adapterName,
          write_store: ownedByProject.name,
          read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
        },
        summary: `按 project.id 识别并复用项目记忆库：${ownedByProject.name}${
          verifiedReadOnly.length > 0 ? `（只读库: ${verifiedReadOnly.join(", ")}）` : ""
        }`,
        warnings,
        pending,
      };
    }

    // 3. Check if a store with the suggested name exists with unknown/different ownership.
    const sameNameStore = allStores.find((s) => s.name === suggestedName);
    if (sameNameStore) {
      if (sameNameStore.ownerProjectId === input.projectId) {
        return {
          memory: {
            mode: "create",
            status: "ready",
            adapter: adapterName,
            write_store: sameNameStore.name,
            read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
          },
          summary: `复用项目记忆库：${sameNameStore.name}`,
          warnings,
          pending,
        };
      }

      // Ownership conflict -> ask user in interactive mode, otherwise mark conflict pending.
      if (input.ui.hasUI) {
        const optBind = `绑定已有库 "${suggestedName}"`;
        const optRename = "换一个名称创建新库";
        const optSkip = "暂不绑定（稍后处理）";
        const choice = await input.ui.select(
          `后端已存在同名记忆库 "${suggestedName}"，且无法确认归属于当前项目 (${input.projectId})，请选择：`,
          [optBind, optRename, optSkip],
        );

        if (choice === optBind) {
          return {
            memory: {
              mode: "bind",
              status: "ready",
              adapter: adapterName,
              write_store: suggestedName,
              read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
            },
            summary: `用户确认绑定已有同名记忆库：${suggestedName}`,
            warnings,
            pending,
          };
        }

        if (choice === optRename) {
          const altSuggestion = `${suggestedName}-2`;
          const entered = await input.ui.input("请输入新的项目记忆库名称：", altSuggestion);
          const newName = (entered?.trim() || altSuggestion).trim();
          const created = await input.adapter.createStore({
            name: newName,
            projectId: input.projectId,
            projectName: input.projectName,
          });
          return {
            memory: {
              mode: "create",
              status: "ready",
              adapter: adapterName,
              write_store: created.name,
              read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
            },
            summary: `已换名创建并绑定项目记忆库：${created.name}`,
            warnings,
            pending,
          };
        }
      }

      const conflictMsg = `后端已存在同名记忆库 "${suggestedName}" 但无法确认归属，需确认绑定已有库或换名创建。`;
      warnings.push(conflictMsg);
      pending.push(conflictMsg);
      return {
        memory: {
          mode: "create",
          status: "conflict",
          adapter: adapterName,
          write_store: suggestedName,
          read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
          error: conflictMsg,
        },
        summary: conflictMsg,
        warnings,
        pending,
      };
    }

    // 4. Create new store for this project.
    const created = await input.adapter.createStore({
      name: suggestedName,
      projectId: input.projectId,
      projectName: input.projectName,
    });
    return {
      memory: {
        mode: "create",
        status: "ready",
        adapter: adapterName,
        write_store: created.name,
        read_only_stores: verifiedReadOnly.length > 0 ? verifiedReadOnly : undefined,
      },
      summary: `已创建并绑定项目记忆库：${created.name}${
        verifiedReadOnly.length > 0 ? `（只读库: ${verifiedReadOnly.join(", ")}）` : ""
      }`,
      warnings,
      pending,
    };
  } catch (err) {
    const msg =
      err instanceof MemoryAdapterError
        ? err.message
        : `创建项目记忆库 "${suggestedName}" 失败：${err instanceof Error ? err.message : String(err)}`;
    warnings.push(msg);
    pending.push(`待重试创建记忆库 "${suggestedName}"`);
    return {
      memory: {
        mode: "create",
        status: "failed",
        adapter: adapterName,
        write_store: suggestedName,
        read_only_stores: readOnlyStores.length > 0 ? readOnlyStores : undefined,
        error: msg,
      },
      summary: msg,
      warnings,
      pending,
    };
  }
}
