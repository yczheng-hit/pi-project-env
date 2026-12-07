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
  /** Binary name or full command string (e.g. "basic-memory", "bm", or "uvx --from basic-memory basic-memory"). */
  binary?: string;
  /** Extra leading arguments passed before subcommands (e.g. ["--from", "basic-memory", "basic-memory"] when binary="uvx"). */
  baseArgs?: string[];
  /** Directory under which new project memory stores are created. */
  baseDir?: string;
  timeoutMs?: number;
  /** Optional environment overrides (e.g. isolated HOME for tests). */
  env?: NodeJS.ProcessEnv;
}

function splitCommand(spec: string): { binary: string; args: string[] } {
  const parts = spec.trim().split(/\s+/).filter(Boolean);
  return {
    binary: parts[0] ?? "basic-memory",
    args: parts.slice(1),
  };
}

/**
 * Adapter for Basic Memory CLI (`basic-memory` / `bm` v1.1+).
 * Verified commands:
 * - `basic-memory --version`
 * - `basic-memory project list --local --json` -> `{ projects: [{ name, local_path, ... }] }`
 * - `basic-memory project add <name> <path> --local --no-wait`
 *
 * Ownership is tracked via `.project-env-owner.json` inside each store directory
 * so retries and repeated runs can match stores by stable `project.id`.
 */
export class BasicMemoryAdapter implements MemoryAdapter {
  readonly name = "basic-memory";
  private readonly binary: string;
  private readonly baseArgs: string[];
  private readonly baseDir: string;
  private readonly timeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  constructor(options: BasicMemoryAdapterOptions = {}) {
    const rawBin = options.binary ?? process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN ?? "basic-memory";
    if (options.baseArgs) {
      this.binary = rawBin;
      this.baseArgs = [...options.baseArgs];
    } else {
      const parsed = splitCommand(rawBin);
      this.binary = parsed.binary;
      this.baseArgs = parsed.args;
    }

    const effectiveHome = options.env?.HOME ?? process.env.HOME ?? homedir();
    this.baseDir =
      options.baseDir ??
      process.env.PI_PROJECT_ENV_BASIC_MEMORY_DIR ??
      join(effectiveHome, "basic-memory");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.env = options.env;
  }

  private resolveHomeDir(): string {
    return this.env?.HOME ?? process.env.HOME ?? homedir();
  }

  private expandTilde(inputPath?: string): string | undefined {
    if (!inputPath) return undefined;
    if (inputPath === "~") return this.resolveHomeDir();
    if (inputPath.startsWith("~/")) {
      return join(this.resolveHomeDir(), inputPath.slice(2));
    }
    return inputPath;
  }

  private async runCli(args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.binary, [...this.baseArgs, ...args], {
        timeout: this.timeoutMs,
        encoding: "utf8",
        env: this.env ? { ...process.env, ...this.env } : process.env,
      });
      return stdout;
    } catch (err: unknown) {
      const error = err as NodeJS.ErrnoException & { stderr?: string };
      if (error.code === "ENOENT") {
        throw new MemoryAdapterError(
          "UNAVAILABLE",
          `未找到 Basic Memory CLI (${this.binary})，请先安装 basic-memory 或通过 PI_PROJECT_ENV_BASIC_MEMORY_BIN 配置可用命令。`,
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
    const resolved = this.expandTilde(storePath);
    if (!resolved) return undefined;
    const markerPath = join(resolved, OWNER_MARKER_FILE);
    if (!existsSync(markerPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as { projectId?: string };
      return typeof parsed.projectId === "string" ? parsed.projectId : undefined;
    } catch {
      return undefined;
    }
  }

  private parseProjectListJson(output: string): MemoryStoreInfo[] {
    const trimmed = output.trim();
    if (!trimmed) return [];

    // Locate JSON payload in case CLI emitted leading info/progress lines.
    const jsonStart = Math.min(
      ...[trimmed.indexOf("{"), trimmed.indexOf("[")].filter((i) => i >= 0),
    );
    if (!Number.isFinite(jsonStart)) {
      throw new MemoryAdapterError(
        "COMMAND_FAILED",
        `无法解析 basic-memory project list --json 输出: ${trimmed.slice(0, 200)}`,
      );
    }

    const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { projects?: unknown[] }).projects)
        ? (parsed as { projects: unknown[] }).projects
        : [];

    const stores: MemoryStoreInfo[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : undefined;
      const rawPath =
        typeof rec.local_path === "string" && rec.local_path.trim()
          ? rec.local_path.trim()
          : typeof rec.path === "string" && rec.path.trim()
            ? rec.path.trim()
            : undefined;
      const resolvedPath = this.expandTilde(rawPath);
      if (name) {
        stores.push({
          name,
          path: resolvedPath,
          ownerProjectId: this.readOwnerProjectId(resolvedPath),
        });
      }
    }
    return stores;
  }

  async listStores(): Promise<MemoryStoreInfo[]> {
    const out = await this.runCli(["project", "list", "--local", "--json"]);
    return this.parseProjectListJson(out);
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
    // Write ownership marker before registering so even an interrupted local YAML write leaves clear ownership.
    writeFileSync(
      join(storePath, OWNER_MARKER_FILE),
      JSON.stringify({ projectId: req.projectId, projectName: req.projectName }, null, 2) + "\n",
      "utf8",
    );

    await this.runCli(["project", "add", req.name, storePath, "--local", "--no-wait"]);

    return {
      name: req.name,
      path: storePath,
      ownerProjectId: req.projectId,
    };
  }
}
