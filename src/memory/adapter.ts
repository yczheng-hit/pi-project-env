import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface MemoryStoreInfo {
  name: string;
  path?: string;
  ownerProjectId?: string;
}

export interface CreateStoreRequest {
  name: string;
  projectId: string;
  projectName: string;
}

export type MemoryAdapterErrorCode = "UNAVAILABLE" | "ALREADY_EXISTS" | "COMMAND_FAILED";

export class MemoryAdapterError extends Error {
  readonly code: MemoryAdapterErrorCode;

  constructor(code: MemoryAdapterErrorCode, message: string) {
    super(message);
    this.name = "MemoryAdapterError";
    this.code = code;
  }
}

export interface MemoryAdapter {
  readonly name: string;
  isAvailable(): Promise<{ ok: true } | { ok: false; reason: string }>;
  listStores(): Promise<MemoryStoreInfo[]>;
  getStore(name: string): Promise<MemoryStoreInfo | undefined>;
  createStore(req: CreateStoreRequest): Promise<MemoryStoreInfo>;
}

const OWNER_MARKER_FILE = ".project-env-owner.json";

export interface BasicMemoryAdapterOptions {
  binary?: string;
  baseDir?: string;
  timeoutMs?: number;
}

/**
 * Adapter for Basic Memory CLI (`basic-memory`).
 * Uses `basic-memory project list` and `basic-memory project add <name> <path>`.
 * Ownership is tracked via `.project-env-owner.json` inside the store directory
 * so retries and repeated runs can reliably match stores by `project.id`.
 */
export class BasicMemoryAdapter implements MemoryAdapter {
  readonly name = "basic-memory";
  private readonly binary: string;
  private readonly baseDir: string;
  private readonly timeoutMs: number;

  constructor(options: BasicMemoryAdapterOptions = {}) {
    this.binary = options.binary ?? process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN ?? "basic-memory";
    this.baseDir =
      options.baseDir ??
      process.env.PI_PROJECT_ENV_BASIC_MEMORY_DIR ??
      join(homedir(), "basic-memory");
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async runCli(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.binary, args, {
        timeout: this.timeoutMs,
        encoding: "utf8",
      });
      return stdout;
    } catch (err: unknown) {
      const error = err as NodeJS.ErrnoException & { stderr?: string };
      if (error.code === "ENOENT") {
        throw new MemoryAdapterError(
          "UNAVAILABLE",
          `未找到 Basic Memory CLI (${this.binary})，请先安装 basic-memory 或配置可用适配器。`,
        );
      }
      const detail = error.stderr?.trim() || error.message || String(err);
      throw new MemoryAdapterError("COMMAND_FAILED", `Basic Memory 命令执行失败: ${detail}`);
    }
  }

  async isAvailable(): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await this.runCli(["--version"]);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: msg };
    }
  }

  private readOwnerProjectId(storePath?: string): string | undefined {
    if (!storePath) return undefined;
    const markerPath = join(storePath, OWNER_MARKER_FILE);
    if (!existsSync(markerPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { projectId?: string };
      return typeof parsed.projectId === "string" ? parsed.projectId : undefined;
    } catch {
      return undefined;
    }
  }

  private parseProjectList(output: string): MemoryStoreInfo[] {
    const trimmed = output.trim();
    if (!trimmed) return [];

    // Support JSON output if Basic Memory returns JSON.
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const items = Array.isArray(parsed)
          ? parsed
          : Array.isArray((parsed as { projects?: unknown[] }).projects)
            ? (parsed as { projects: unknown[] }).projects
            : [];
        const stores: MemoryStoreInfo[] = [];
        for (const item of items) {
          if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const name = typeof rec.name === "string" ? rec.name : undefined;
            const path = typeof rec.path === "string" ? rec.path : undefined;
            if (name) {
              stores.push({ name, path, ownerProjectId: this.readOwnerProjectId(path) });
            }
          }
        }
        return stores;
      } catch {
        // Fall through to text parser
      }
    }

    // Parse table / plain-text lines from `basic-memory project list`.
    const stores: MemoryStoreInfo[] = [];
    for (const rawLine of trimmed.split("\n")) {
      const line = rawLine.trim();
      if (!line || /^[─┌┐└┘├┤┬┴┼=+-]+$/.test(line)) continue;
      if (/^(name|project)\b/i.test(line)) continue;

      // Pipe-separated rich table: │ name │ /path/to/store │ ... │
      if (line.includes("│") || line.includes("|")) {
        const cols = line
          .split(/[│|]/)
          .map((c) => c.trim())
          .filter(Boolean);
        if (cols.length >= 2 && !/^name$/i.test(cols[0])) {
          const name = cols[0].replace(/\s*\(default\)$/i, "").trim();
          const path = cols[1];
          stores.push({ name, path, ownerProjectId: this.readOwnerProjectId(path) });
        }
        continue;
      }

      // Colon-separated: `name: /path`
      const colonMatch = line.match(/^([a-zA-Z0-9._-]+)\s*[:\-]\s*(\S+.*)$/);
      if (colonMatch) {
        const name = colonMatch[1];
        const path = colonMatch[2].trim();
        stores.push({ name, path, ownerProjectId: this.readOwnerProjectId(path) });
      }
    }
    return stores;
  }

  async listStores(): Promise<MemoryStoreInfo[]> {
    const out = await this.runCli(["project", "list"]);
    return this.parseProjectList(out);
  }

  async getStore(name: string): Promise<MemoryStoreInfo | undefined> {
    const stores = await this.listStores();
    return stores.find((s) => s.name === name);
  }

  async createStore(req: CreateStoreRequest): Promise<MemoryStoreInfo> {
    const existing = await this.getStore(req.name);
    if (existing) {
      throw new MemoryAdapterError("ALREADY_EXISTS", `记忆库 "${req.name}" 已存在。`);
    }

    const storePath = join(this.baseDir, req.name);
    mkdirSync(storePath, { recursive: true });
    await this.runCli(["project", "add", req.name, storePath]);

    // Write lightweight ownership marker inside the newly created store directory.
    writeFileSync(
      join(storePath, OWNER_MARKER_FILE),
      JSON.stringify({ projectId: req.projectId, projectName: req.projectName }, null, 2) + "\n",
      "utf8",
    );

    return {
      name: req.name,
      path: storePath,
      ownerProjectId: req.projectId,
    };
  }
}
