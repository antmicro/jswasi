import { Filestat } from "../filesystem.js";
import { basename, dirname } from "../../utils.js";
import { getStoredData, listStoredData, updateStoredData } from "./metadata.js";

export type StoredFilestat = Filestat & {
  // `mtim` is used only if it was set for this version of the file. The browser
  // keeps the time of the last change, `modified` is a copy of it.
  modified?: number;
  // Target of a symbolic link
  target?: string;
};

type Message = {
  changed: [string, StoredFilestat][];
  deleted: string[];
  // Files with new contents
  written: string[];
};

// Metadata of a filesystem. Everything is in memory, so finding a file does not
// need any calls to the browser. Changes are stored in IndexedDB and sent to
// other pages that use the same filesystem. Paths start with the name of the
// filesystem.
export class MetadataCache {
  private stats = new Map<string, StoredFilestat>();
  private children = new Map<string, Set<string>>();
  // All stored data is in memory
  private isLoaded: boolean = false;
  private unsaved = new Map<string, StoredFilestat | undefined>();
  private channel: BroadcastChannel | undefined;

  constructor(
    public readonly label: string,
    private onRemoteChange: (path: string) => void
  ) {}

  async load(): Promise<void> {
    // Other pages can change the data while it is being read
    if (typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(`jswasi-fsa:${this.label}`);
      // Do not keep node.js alive in tests
      (this.channel as any).unref?.();
      this.channel.onmessage = ({ data }: MessageEvent<Message>) => {
        data.changed.forEach(([path, stat]) => this.store(path, stat));
        data.deleted.forEach((path) => this.store(path, undefined));
        for (const path of [
          ...data.changed.map(([key]) => key),
          ...data.deleted,
          ...data.written,
        ])
          this.onRemoteChange(path);
      };
    }

    const stored = await listStoredData<StoredFilestat>(this.label);
    if (stored === undefined) return;
    for (const [path, stat] of stored)
      if (!this.stats.has(path)) this.store(path, stat);
    this.isLoaded = true;
  }

  private store(path: string, stat: StoredFilestat | undefined) {
    const parent = dirname(path);
    if (stat !== undefined) {
      this.stats.set(path, stat);
      if (!this.children.has(parent)) this.children.set(parent, new Set());
      this.children.get(parent).add(basename(path));
    } else {
      this.stats.delete(path);
      this.children.get(parent)?.delete(basename(path));
    }
  }

  async get(path: string): Promise<StoredFilestat | undefined> {
    const stat = this.stats.get(path);
    if (stat !== undefined || this.isLoaded) return stat;
    return getStoredData<StoredFilestat>(path);
  }

  list(path: string): string[] {
    return [...(this.children.get(path) ?? [])];
  }

  // Changes that are made at the same time are stored together
  set(path: string, stat: StoredFilestat | undefined) {
    this.store(path, stat);
    if (this.unsaved.size === 0) setTimeout(() => this.save(), 0);
    this.unsaved.set(path, stat);
  }

  private save() {
    const message: Message = { changed: [], deleted: [], written: [] };
    this.unsaved.forEach((stat, path) =>
      stat === undefined
        ? message.deleted.push(path)
        : message.changed.push([path, stat])
    );
    this.unsaved.clear();
    updateStoredData(message.changed, message.deleted);
    this.channel?.postMessage(message);
  }

  announceWrite(path: string) {
    this.channel?.postMessage({ changed: [], deleted: [], written: [path] });
  }
}
