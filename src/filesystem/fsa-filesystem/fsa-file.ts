import { StoredFilestat } from "./metadata-cache.js";

const PAGE_SIZE = 65536;
// Changes are written to the disk when the file is closed or synchronized, after
// SAVE_DELAY milliseconds, or if there are too many of them
const SAVE_DELAY = 1000;
const MAX_CHANGED_PAGES = 512;
const MAX_CACHED_PAGES = 256;

// Contents of an open file. All descriptors of a file share it, so they see the
// changes of each other. The browser makes changes visible only after the whole
// file is written, and each small read or write would need a separate call.
export class FsaFile {
  size: number = 0;
  // Time of the last change in milliseconds
  modified: number = 0;
  // Other parts of the file are in `disk`
  private pages = new Map<number, Uint8Array>();
  private changed = new Set<number>();
  private disk: File | undefined = undefined;
  // Number of bytes in `disk` that are still a part of the file
  private diskSize: number = 0;
  private isTruncated: boolean = false;
  isDeleted: boolean = false;
  private timer: ReturnType<typeof setTimeout> | undefined = undefined;
  // Operations run one after another
  private queue: Promise<unknown> = Promise.resolve();

  // Metadata of a deleted file that is still open
  stat: StoredFilestat | undefined = undefined;

  constructor(
    // Descriptors can have an older one
    public path: string,
    private getHandle: (path: string) => Promise<FileSystemFileHandle>,
    // Called when the size and the time of the file on the disk are known
    private onUpdate: (file: FsaFile, isSaved: boolean) => void = () => {}
  ) {}

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  private async open(isSaved: boolean = false): Promise<void> {
    if (this.disk !== undefined || this.isDeleted) return;
    this.disk = await (await this.getHandle(this.path)).getFile();
    this.size = this.diskSize = this.disk.size;
    this.modified = this.disk.lastModified;
    this.onUpdate(this, isSaved);
  }

  // Get the size and the time
  load(): Promise<void> {
    return this.run(() => this.open());
  }

  // Load pages [first, last] that are not in memory
  private async loadPages(first: number, last: number): Promise<void> {
    for (let page = first; page <= last; page++) {
      if (this.pages.has(page)) continue;
      let end = page + 1;
      while (end <= last && !this.pages.has(end)) end++;

      const start = page * PAGE_SIZE;
      const stop = Math.min(end * PAGE_SIZE, this.diskSize);
      const data =
        start < stop
          ? new Uint8Array(await this.disk.slice(start, stop).arrayBuffer())
          : new Uint8Array(0);
      for (; page < end; page++) {
        const part = data.subarray((page * PAGE_SIZE) - start, (page + 1) * PAGE_SIZE - start);
        if (part.length === PAGE_SIZE) this.pages.set(page, part);
        else {
          const padded = new Uint8Array(PAGE_SIZE);
          padded.set(part);
          this.pages.set(page, padded);
        }
      }
    }
  }

  private evictPages() {
    if (this.isDeleted || this.pages.size - this.changed.size <= MAX_CACHED_PAGES) return;
    for (const page of this.pages.keys())
      if (!this.changed.has(page)) this.pages.delete(page);
  }

  read(position: number, len: number): Promise<ArrayBuffer> {
    return this.run(async () => {
      await this.open();
      const size = Math.max(0, Math.min(len, this.size - position));
      if (size === 0) return new ArrayBuffer(0);

      const end = position + size;
      if (size > MAX_CACHED_PAGES * PAGE_SIZE && this.changed.size === 0 && end <= this.diskSize)
        return this.disk.slice(position, end).arrayBuffer();

      const first = Math.floor(position / PAGE_SIZE);
      const last = Math.floor((end - 1) / PAGE_SIZE);
      await this.loadPages(first, last);
      const result = new Uint8Array(size);
      for (let page = first; page <= last; page++) {
        const start = page * PAGE_SIZE;
        const from = Math.max(position, start);
        const to = Math.min(end, start + PAGE_SIZE);
        result.set(this.pages.get(page).subarray(from - start, to - start), from - position);
      }
      this.evictPages();
      return result.buffer;
    });
  }

  // `position` is undefined to write at the end. Returns the position after the
  // written data.
  write(buffer: ArrayBuffer, position?: number): Promise<number> {
    return this.run(async () => {
      await this.open();
      const data = new Uint8Array(buffer);
      const start = position ?? this.size;
      const end = start + data.length;
      if (data.length === 0) return end;

      for (let offset = start; offset < end; ) {
        const page = Math.floor(offset / PAGE_SIZE);
        const pageStart = page * PAGE_SIZE;
        const to = Math.min(end, pageStart + PAGE_SIZE);
        await this.loadPages(page, page);
        this.pages.get(page).set(data.subarray(offset - start, to - start), offset - pageStart);
        this.changed.add(page);
        offset = to;
      }
      this.size = Math.max(this.size, end);
      this.modified = Date.now();
      this.saveLater();
      if (this.changed.size > MAX_CHANGED_PAGES) await this.save();
      return end;
    });
  }

  truncate(size: number): Promise<void> {
    return this.run(async () => {
      await this.open();
      if (size < this.size) {
        for (const page of [...this.pages.keys()]) {
          const start = page * PAGE_SIZE;
          if (start >= size) {
            this.pages.delete(page);
            this.changed.delete(page);
          } else if (size < start + PAGE_SIZE) this.pages.get(page).fill(0, size - start);
        }
        this.diskSize = Math.min(this.diskSize, size);
      }
      if (size !== this.size) this.isTruncated = true;
      this.size = size;
      this.modified = Date.now();
      this.saveLater();
    });
  }

  private saveLater() {
    if (this.timer !== undefined || this.isDeleted) return;
    // If this fails, the next write, sync or close tries again and gets the error
    this.timer = setTimeout(() => this.flush().catch(() => {}), SAVE_DELAY);
    // Do not keep node.js alive in tests
    (this.timer as any).unref?.();
  }

  private async save(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.isDeleted || (this.changed.size === 0 && !this.isTruncated)) return;

    const isInMemory = this.pages.size === Math.ceil(this.size / PAGE_SIZE);
    // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
    // @ts-ignore
    const writer = await (await this.getHandle(this.path)).createWritable({
      keepExistingData: !isInMemory,
    });
    if (this.isTruncated && !isInMemory) {
      // Remove the old data before the file is extended
      await writer.write({ type: "truncate", size: this.diskSize });
      await writer.write({ type: "truncate", size: this.size });
    }
    const pages = [...(isInMemory ? this.pages.keys() : this.changed)].sort((a, b) => a - b);
    for (let i = 0; i < pages.length; ) {
      const first = pages[i];
      const parts = [];
      for (; i < pages.length && pages[i] === first + parts.length; i++)
        parts.push(this.pages.get(pages[i]).subarray(0, this.size - pages[i] * PAGE_SIZE));
      await writer.write({
        type: "write",
        position: first * PAGE_SIZE,
        data: new Blob(parts as BlobPart[]),
      });
    }
    await writer.close();

    this.changed.clear();
    this.isTruncated = false;
    this.disk = undefined;
    await this.open(true);
    this.evictPages();
  }

  flush(): Promise<void> {
    return this.run(() => this.save());
  }

  // Another page has changed the file
  reload(): Promise<void> {
    return this.run(async () => {
      if (this.changed.size > 0 || this.isTruncated || this.isDeleted) return;
      this.pages.clear();
      this.disk = undefined;
    });
  }

  // Run an operation that moves the file to another path
  relocate(path: string, move: () => Promise<void>): Promise<void> {
    return this.run(async () => {
      await this.save();
      await move();
      this.path = path;
      // The browser can refuse to read the old file
      if (this.disk === undefined) return;
      this.disk = await (await this.getHandle(path)).getFile();
      this.modified = this.disk.lastModified;
    });
  }

  // The file is going to be deleted, but programs can still use it
  detach(stat?: StoredFilestat): Promise<void> {
    return this.run(async () => {
      if (this.isDeleted) return;
      await this.open();
      if (this.size > 0) await this.loadPages(0, Math.floor((this.size - 1) / PAGE_SIZE));
      this.isDeleted = true;
      this.stat = stat && { ...stat, nlink: 0n };
      this.diskSize = 0;
    });
  }
}
