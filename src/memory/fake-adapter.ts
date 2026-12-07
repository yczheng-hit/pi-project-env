import {
  MemoryAdapterError,
  type CreateStoreRequest,
  type MemoryAdapter,
  type MemoryStoreInfo,
} from "./adapter.js";

export interface FakeMemoryAdapterOptions {
  available?: boolean;
  unavailableReason?: string;
  failOnCreate?: string;
  initialStores?: MemoryStoreInfo[];
}

export class FakeMemoryAdapter implements MemoryAdapter {
  readonly name = "basic-memory-fake";
  available: boolean;
  unavailableReason: string;
  failOnCreate?: string;
  createCalls = 0;
  private readonly stores = new Map<string, MemoryStoreInfo>();

  constructor(options: FakeMemoryAdapterOptions = {}) {
    this.available = options.available ?? true;
    this.unavailableReason = options.unavailableReason ?? "simulated backend offline";
    this.failOnCreate = options.failOnCreate;
    for (const store of options.initialStores ?? []) {
      this.stores.set(store.name, { ...store });
    }
  }

  async isAvailable(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!this.available) {
      return { ok: false, reason: this.unavailableReason };
    }
    return { ok: true };
  }

  async listStores(): Promise<MemoryStoreInfo[]> {
    if (!this.available) {
      throw new MemoryAdapterError("UNAVAILABLE", this.unavailableReason);
    }
    return [...this.stores.values()].map((s) => ({ ...s }));
  }

  async getStore(name: string): Promise<MemoryStoreInfo | undefined> {
    if (!this.available) {
      throw new MemoryAdapterError("UNAVAILABLE", this.unavailableReason);
    }
    const found = this.stores.get(name);
    return found ? { ...found } : undefined;
  }

  async createStore(req: CreateStoreRequest): Promise<MemoryStoreInfo> {
    if (!this.available) {
      throw new MemoryAdapterError("UNAVAILABLE", this.unavailableReason);
    }
    if (this.failOnCreate) {
      throw new MemoryAdapterError("COMMAND_FAILED", this.failOnCreate);
    }
    if (this.stores.has(req.name)) {
      throw new MemoryAdapterError("ALREADY_EXISTS", `记忆库 "${req.name}" 已存在。`);
    }
    this.createCalls += 1;
    const info: MemoryStoreInfo = {
      name: req.name,
      path: `/fake-memory/${req.name}`,
      ownerProjectId: req.projectId,
    };
    this.stores.set(req.name, info);
    return { ...info };
  }

  getAllStoresForTest(): MemoryStoreInfo[] {
    return [...this.stores.values()].map((s) => ({ ...s }));
  }
}
