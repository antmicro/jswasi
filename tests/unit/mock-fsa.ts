// Filesystem Access API in memory
const encode = async (data: any): Promise<Uint8Array> =>
  new Uint8Array(await new Blob([data]).arrayBuffer());

export class MockFile {
  kind = "file";
  data = new Uint8Array(0);
  lastModified = 1;
  writes = 0;

  async getFile() {
    const { data, lastModified } = this;
    return {
      size: data.length,
      lastModified,
      arrayBuffer: async () => data.slice().buffer,
      slice: (from: number, to: number) => ({
        arrayBuffer: async () => data.slice(from, to).buffer,
      }),
    };
  }

  async createWritable({ keepExistingData = false } = {}) {
    let data = keepExistingData ? this.data.slice() : new Uint8Array(0);
    const resize = (size: number) => {
      const result = new Uint8Array(size);
      result.set(data.subarray(0, size));
      data = result;
    };
    return {
      write: async (chunk: any) => {
        if (chunk.type === "truncate") return resize(chunk.size);
        const { position = 0, data: content = chunk } = chunk;
        const bytes = await encode(content);
        if (position + bytes.length > data.length) resize(position + bytes.length);
        data.set(bytes, position);
      },
      close: async () => {
        this.data = data;
        this.lastModified++;
        this.writes++;
      },
    };
  }
}

const error = (name: string) => new DOMException("", name);

export class MockDirectory {
  kind = "directory";
  files = new Map<string, MockFile | MockDirectory>();
  // Number of calls that search this directory
  searches = 0;
  canMove = true;

  private get<T>(name: string, type: new () => T, create: boolean): T {
    this.searches++;
    const entry = this.files.get(name);
    if (entry instanceof type) return entry as T;
    if (entry !== undefined) throw error("TypeMismatchError");
    if (!create) throw error("NotFoundError");
    const result = new type();
    this.files.set(name, result as any);
    return result;
  }
  async getFileHandle(name: string, { create = false } = {}) {
    const file = this.get(name, MockFile, create);
    return Object.assign(file, {
      move: async (directory: MockDirectory, target: string) => {
        if (!this.canMove) throw error("NoModificationAllowedError");
        this.files.delete(name);
        directory.files.set(target, file);
      },
    });
  }
  async getDirectoryHandle(name: string, { create = false } = {}) {
    return this.get(name, MockDirectory, create);
  }
  async removeEntry(name: string) {
    const entry = this.files.get(name);
    if (entry === undefined) throw error("NotFoundError");
    if (entry instanceof MockDirectory && entry.files.size > 0)
      throw error("InvalidModificationError");
    this.files.delete(name);
  }
}
