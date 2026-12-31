import {
  Filesystem,
  Filestat,
  Descriptor,
  Rights,
  Fdflags,
  OpenFlags,
  LookupFlags,
  getInodeRandom,
  FilesystemSpace,
} from "../filesystem.js";
import { stringToBool, basename, msToNs } from "../../utils.js";
import * as constants from "../../constants.js";
import { getStoredData, setStoredData } from "./metadata.js";
import { MetadataCache, StoredFilestat } from "./metadata-cache.js";
import { FsaFile } from "./fsa-file.js";
import {
  createNamedFifo,
  openNamedFifo,
} from "../virtual-filesystem/devices/named-fifo.js";
// @ts-ignore
import * as vfs from "../../third_party/vfs.js";
import { mapErr, getTopLevelHandle, getHostDirectoryHandle } from "./utils.js";
import {
  FsaDirectoryDescriptor,
  FsaFileDescriptor,
  FsaNode,
} from "./fsa-descriptors.js";

type FsaFilesystemOpts = {
  name?: string;
  keepMetadata?: string;
  prompt?: string; // prompt for local directory
  create?: string; // create partition if not present
};

// Result of a search. If it fails, `index` is the position of the separator after
// the component that failed, or -1 if it was the last one. `path` is the path of
// the last component that was found or failed.
type SearchResult = {
  err: number;
  index: number;
  path: string;
  // Undefined if the component does not exist
  filetype?: number;
};

const MAX_CACHED_HANDLES = 1000;
// Entries of deleted objects are removed when there are more files than this
const MAX_FILES = 1000;

export class FsaFilesystem implements Filesystem {
  private rootHandle: FileSystemDirectoryHandle;
  // Undefined if the filesystem does not keep metadata
  private metadata: MetadataCache | undefined;
  private directories = new Map<string, Promise<FileSystemDirectoryHandle>>();
  // Files that descriptors use
  private files = new Map<string, WeakRef<FsaFile>>();
  // Size and time of files that were read from the disk
  private infos = new Map<string, { size: number; modified: number }>();
  // Data of fifos is only in memory. On disk, each of them is an empty file and
  // there is a list of their metadata paths.
  private fifos: Record<string, vfs.Fifo> = {};

  fsname(): string {
    return "FsaFilesystem";
  }

  // All filesystems of this type share the storage of the page
  async getSpace(): Promise<FilesystemSpace> {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return { total: quota, free: Math.max(0, quota - usage) };
  }

  private metadataPath(path: string): string {
    return this.metadata.label + path;
  }

  private getStat(path: string): Promise<StoredFilestat | undefined> {
    return this.metadata.get(this.metadataPath(path));
  }

  private setStat(path: string, stat: StoredFilestat | undefined) {
    this.metadata?.set(this.metadataPath(path), stat);
  }

  // The path is absolute or relative to the descriptor. The result does not have
  // empty components and the root directory is an empty string.
  private localPath(desc: Descriptor | undefined, path: string): string {
    const start = desc instanceof FsaDirectoryDescriptor ? desc.node.path : "";
    const components = path.split("/").filter((component) => component !== "");
    return [start, ...components].join("/");
  }

  private async directoryHandle(path: string): Promise<FileSystemDirectoryHandle> {
    if (path === "") return this.rootHandle;
    // Local directories can change at any time
    if (this.metadata === undefined) return this.findDirectory(path);

    let handle = this.directories.get(path);
    if (handle === undefined) {
      handle = this.findDirectory(path);
      if (this.directories.size >= MAX_CACHED_HANDLES) this.directories.clear();
      this.directories.set(path, handle);
      handle.catch(() => this.directories.delete(path));
    }
    return handle;
  }

  private async findDirectory(path: string): Promise<FileSystemDirectoryHandle> {
    const parent = await this.directoryHandle(path.slice(0, path.lastIndexOf("/")));
    return parent.getDirectoryHandle(basename(path));
  }

  private async fileHandle(
    path: string,
    options?: { create: boolean }
  ): Promise<FileSystemFileHandle> {
    const parent = await this.directoryHandle(path.slice(0, path.lastIndexOf("/")));
    return parent.getFileHandle(basename(path), options);
  }

  // Find the type of one component, its parent has to exist
  private async findType(path: string): Promise<{ err: number; filetype?: number }> {
    if (path === "")
      return { err: constants.WASI_ESUCCESS, filetype: constants.WASI_FILETYPE_DIRECTORY };

    if (this.metadata !== undefined) {
      const stat = await this.getStat(path);
      return stat === undefined
        ? { err: constants.WASI_ENOENT }
        : { err: constants.WASI_ESUCCESS, filetype: stat.filetype };
    }

    try {
      await this.directoryHandle(path);
      return { err: constants.WASI_ESUCCESS, filetype: constants.WASI_FILETYPE_DIRECTORY };
    } catch (e) {
      const err = this.getError(e, true);
      return err === constants.WASI_ENOTDIR
        ? { err: constants.WASI_ESUCCESS, filetype: constants.WASI_FILETYPE_REGULAR_FILE }
        : { err };
    }
  }

  private getError(e: unknown, isDir: boolean): number {
    return e instanceof DOMException ? mapErr(e, isDir) : constants.WASI_EINVAL;
  }

  private async find(path: string): Promise<SearchResult> {
    // Usually the whole path exists
    if (this.metadata !== undefined) {
      const { err, filetype } = await this.findType(path);
      if (err === constants.WASI_ESUCCESS) return { err, index: -1, path, filetype };
    }

    for (let index = path.indexOf("/", 1); index !== -1; index = path.indexOf("/", index + 1)) {
      const parent = path.slice(0, index);
      const { err, filetype } = await this.findType(parent);
      if (err !== constants.WASI_ESUCCESS) return { err, index, path: parent };
      if (filetype !== constants.WASI_FILETYPE_DIRECTORY)
        return { err: constants.WASI_ENOTDIR, index, path: parent, filetype };
    }
    return { ...(await this.findType(path)), index: -1, path };
  }

  // Check that a new entry can be created in a directory
  private async checkNew(path: string): Promise<number> {
    const { err } = await this.find(path);
    if (err === constants.WASI_ESUCCESS) return constants.WASI_EEXIST;
    if (err !== constants.WASI_ENOENT) return err;
    const parent = await this.find(path.slice(0, path.lastIndexOf("/")));
    return parent.err;
  }

  private liveFile(path: string): FsaFile | undefined {
    return this.files.get(path)?.deref();
  }

  private getFile(path: string): FsaFile {
    let file = this.liveFile(path);
    if (file === undefined) {
      file = this.createFile(path);
      if (this.files.size > MAX_FILES)
        this.files.forEach((ref, key) => {
          if (ref.deref() === undefined) this.files.delete(key);
        });
      this.files.set(path, new WeakRef(file));
    }
    return file;
  }

  // The browser can stop a page in the background without a warning
  private saveInBackground() {
    if (typeof document === "undefined") return;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden")
        this.files.forEach((ref) => ref.deref()?.flush().catch(() => {}));
    });
  }

  private createFile(path: string): FsaFile {
    return new FsaFile(
      path,
      (current) => this.fileHandle(current),
      ({ path: current, size, modified }, isSaved) => {
        this.infos.set(current, { size, modified });
        if (isSaved) this.metadata?.announceWrite(this.metadataPath(current));
      }
    );
  }

  private async getInfo(path: string): Promise<{ size: number; modified: number }> {
    const file = this.liveFile(path);
    if (file === undefined && this.metadata !== undefined && this.infos.has(path))
      return this.infos.get(path);
    const { size, modified } = await this.loadFile(file ?? this.createFile(path));
    return { size, modified };
  }

  private async loadFile(file: FsaFile): Promise<FsaFile> {
    await file.load();
    return file;
  }

  // Another page has changed the file
  private forget(metadataPath: string) {
    const path = metadataPath.slice(this.metadata.label.length);
    this.infos.delete(path);
    this.directories.delete(path);
    this.liveFile(path)?.reload();
  }

  // The old file with this path does not exist anymore
  private async forgetFile(path: string) {
    await this.liveFile(path)?.detach(
      this.metadata && (await this.getStat(path))
    );
    this.files.delete(path);
    this.infos.delete(path);
  }

  private getNode(
    path: string,
    getFile: () => FsaFile | undefined = () => undefined
  ): FsaNode {
    if (this.metadata === undefined) return { path };
    return {
      path,
      getStat: async () => {
        const file = getFile();
        return file?.isDeleted ? file.stat : this.getStat(file?.path ?? path);
      },
      setStat: (stat) => {
        const file = getFile();
        if (file?.isDeleted) file.stat = stat;
        else this.setStat(file?.path ?? path, stat);
      },
    };
  }

  private async list(path: string): Promise<[string, Filestat][]> {
    if (this.metadata !== undefined) {
      const names = this.metadata.list(this.metadataPath(path));
      const stats = await Promise.all(names.map((name) => this.getStat(`${path}/${name}`)));
      return names.map((name, i) => [name, stats[i]]);
    }

    const result: [string, Filestat][] = [];
    const directory = await this.directoryHandle(path);
    // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
    // @ts-ignore
    for await (const [name, handle] of directory.entries())
      if (!name.endsWith(".crswap"))
        result.push([
          name,
          handle.kind === "directory"
            ? FsaDirectoryDescriptor.defaultFilestat
            : FsaFileDescriptor.defaultFilestat,
        ]);
    return result;
  }

  private createStat(filetype: number, size: number, target?: string): StoredFilestat {
    const now = msToNs(Date.now());
    const stat = {
      dev: 1n,
      ino: getInodeRandom(),
      filetype,
      nlink: 1n,
      size: BigInt(size),
      mtim: now,
      atim: now,
      ctim: now,
    };
    return target === undefined ? stat : { ...stat, target };
  }

  async unlinkat(
    desc: Descriptor | undefined,
    path: string,
    is_dir: boolean
  ): Promise<number> {
    if (desc !== undefined && !(desc instanceof FsaDirectoryDescriptor))
      return constants.WASI_EINVAL;

    const local = this.localPath(desc, path);
    const { err, filetype } = await this.find(local);
    if (err !== constants.WASI_ESUCCESS) return err;
    const isDirectory = filetype === constants.WASI_FILETYPE_DIRECTORY;
    if (is_dir !== isDirectory)
      return is_dir ? constants.WASI_ENOTDIR : constants.WASI_EISDIR;

    try {
      const parent = await this.directoryHandle(local.slice(0, local.lastIndexOf("/")));
      if (!is_dir) await this.forgetFile(local);
      await parent.removeEntry(basename(local), { recursive: false });
    } catch (e) {
      return this.getError(e, true);
    }

    this.directories.delete(local);
    this.setStat(local, undefined);
    if (this.fifos[local] !== undefined) {
      delete this.fifos[local];
      await this.storeFifos();
    }
    return constants.WASI_ESUCCESS;
  }

  async mkdirat(desc: Descriptor | undefined, path: string): Promise<number> {
    if (desc !== undefined && !(desc instanceof FsaDirectoryDescriptor))
      return constants.WASI_ENOTDIR;

    const local = this.localPath(desc, path);
    const err = await this.checkNew(local);
    if (err !== constants.WASI_ESUCCESS) return err;
    try {
      const parent = await this.directoryHandle(local.slice(0, local.lastIndexOf("/")));
      const handle = await parent.getDirectoryHandle(basename(local), { create: true });
      this.directories.set(local, Promise.resolve(handle));
    } catch (e) {
      return this.getError(e, true);
    }
    this.setStat(local, this.createStat(constants.WASI_FILETYPE_DIRECTORY, 4096));
    return constants.WASI_ESUCCESS;
  }

  async symlinkat(
    target: string,
    desc: Descriptor | undefined,
    linkpath: string
  ): Promise<number> {
    if (desc !== undefined && !(desc instanceof FsaDirectoryDescriptor))
      return constants.WASI_EINVAL;

    const local = this.localPath(desc, linkpath);
    const err = await this.checkNew(local);
    if (err !== constants.WASI_ESUCCESS) return err;
    try {
      const symlink = await this.fileHandle(local, { create: true });
      // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
      // @ts-ignore
      const writer = await symlink.createWritable();
      await writer.write(target);
      await writer.close();
    } catch (e) {
      return this.getError(e, false);
    }
    this.setStat(
      local,
      this.createStat(constants.WASI_FILETYPE_SYMBOLIC_LINK, target.length, target)
    );
    return constants.WASI_ESUCCESS;
  }

  async getFilestat(
    path: string
  ): Promise<{ err: number; filestat: Filestat }> {
    const { err, filetype, path: local } = await this.find(this.localPath(undefined, path));
    if (err !== constants.WASI_ESUCCESS) return { err, filestat: undefined };
    if (this.metadata !== undefined) return { err, filestat: await this.getStat(local) };
    const { defaultFilestat } =
      filetype === constants.WASI_FILETYPE_DIRECTORY
        ? FsaDirectoryDescriptor
        : FsaFileDescriptor;
    return { err, filestat: defaultFilestat };
  }

  async open(
    path: string,
    dirflags: LookupFlags,
    oflags: OpenFlags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    fdflags: Fdflags,
    _workerId: number
  ): Promise<{ err: number; index: number; desc: Descriptor }> {
    const local = this.localPath(undefined, path);
    const fifo = this.fifos[local];
    if (fifo !== undefined)
      return openNamedFifo(
        fifo, oflags, fs_rights_base, fs_rights_inheriting, fdflags
      );

    const { path: found, ...result } = await this.find(local);
    let { err, index, filetype } = result;

    if (err === constants.WASI_ENOENT && index === -1 && oflags & constants.WASI_O_CREAT) {
      try {
        await this.fileHandle(local, { create: true });
      } catch (e) {
        return { err: this.getError(e, false), index, desc: undefined };
      }
      filetype = constants.WASI_FILETYPE_REGULAR_FILE;
      this.setStat(local, this.createStat(filetype, 0));
      err = constants.WASI_ESUCCESS;
    } else if (filetype === undefined) {
      return { err, index, desc: undefined };
    } else if (filetype === constants.WASI_FILETYPE_DIRECTORY) {
      if (oflags & constants.WASI_O_CREAT)
        err = oflags & constants.WASI_O_EXCL ? constants.WASI_EEXIST : constants.WASI_EISDIR;
      const desc = new FsaDirectoryDescriptor(
        this.getNode(found),
        () => this.list(found),
        fdflags,
        fs_rights_base,
        fs_rights_inheriting
      );
      return { err, index, desc };
    } else if (index === -1) {
      if (oflags & constants.WASI_O_DIRECTORY) {
        err = constants.WASI_ENOTDIR;
        // A symbolic link that has to be followed can lead to a directory
        if (!(dirflags & constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW))
          return { err, index, desc: undefined };
      }
      if (oflags & constants.WASI_O_CREAT && oflags & constants.WASI_O_EXCL)
        err = constants.WASI_EEXIST;
    }

    // If a component in the middle of the path is not a directory, it can be a
    // symbolic link. The descriptor is needed to read it.
    const desc: FsaFileDescriptor = new FsaFileDescriptor(
      this.getNode(found, () => desc.openFile),
      () => this.getInfo(found),
      () => this.getFile(found),
      filetype,
      fdflags,
      fs_rights_base,
      fs_rights_inheriting
    );
    return { err, index, desc };
  }

  private async moveFile(
    source: string,
    directory: FileSystemDirectoryHandle,
    target: string
  ): Promise<void> {
    const handle = await this.fileHandle(source);
    // Browsers support this only for some filesystems and targets
    if ("move" in handle) {
      try {
        await (handle as any).move(directory, basename(target));
        return;
      } catch (_) {
        // Copy the file
      }
    }
    const data = await (await handle.getFile()).arrayBuffer();
    const copy = await directory.getFileHandle(basename(target), { create: true });
    // @ts-ignore
    const writer = await copy.createWritable();
    await writer.write(data);
    await writer.close();
    const parent = await this.directoryHandle(source.slice(0, source.lastIndexOf("/")));
    await parent.removeEntry(basename(source));
  }

  // Directories can not be renamed, because the browser does not support it.
  // Programs handle EXDEV by copying the files and removing the old ones.
  async renameat(
    oldDesc: Descriptor | undefined,
    oldPath: string,
    newDesc: Descriptor | undefined,
    newPath: string
  ): Promise<number> {
    for (const desc of [oldDesc, newDesc])
      if (desc !== undefined && !(desc instanceof FsaDirectoryDescriptor))
        return constants.WASI_EINVAL;

    const source = this.localPath(oldDesc, oldPath);
    const target = this.localPath(newDesc, newPath);
    const { err, filetype } = await this.find(source);
    if (err !== constants.WASI_ESUCCESS) return err;
    if (filetype === constants.WASI_FILETYPE_DIRECTORY) return constants.WASI_EXDEV;
    if (source === target) return constants.WASI_ESUCCESS;

    const found = await this.find(target);
    if (found.filetype === constants.WASI_FILETYPE_DIRECTORY) return constants.WASI_EISDIR;
    if (found.err !== constants.WASI_ESUCCESS && found.err !== constants.WASI_ENOENT)
      return found.err;

    const file = this.liveFile(source);
    let before: { size: number; modified: number };
    let after: typeof before;
    try {
      const directory = await this.directoryHandle(target.slice(0, target.lastIndexOf("/")));
      await file?.flush();
      before = await this.getInfo(source);
      await this.forgetFile(target);
      const move = () => this.moveFile(source, directory, target);
      await (file === undefined ? move() : file.relocate(target, move));

      this.files.delete(source);
      this.infos.delete(source);
      if (file !== undefined) this.files.set(target, new WeakRef(file));
      after = await this.getInfo(target);
    } catch (e) {
      return this.getError(e, false);
    }

    if (this.metadata !== undefined) {
      let stat = await this.getStat(source);
      // Moving can change the time that the browser keeps
      if (stat.modified !== before.modified) stat = { ...stat, mtim: msToNs(before.modified) };
      this.setStat(target, { ...stat, modified: after.modified });
      this.setStat(source, undefined);
    }
    if (this.fifos[source] !== undefined || this.fifos[target] !== undefined) {
      if (this.fifos[source] === undefined) delete this.fifos[target];
      else this.fifos[target] = this.fifos[source];
      delete this.fifos[source];
      await this.storeFifos();
    }
    return constants.WASI_ESUCCESS;
  }

  async initialize(opts: Record<string, string>): Promise<number> {
    this.saveInBackground();
    const __opts = opts as FsaFilesystemOpts;

    const keepMetadata = __opts.keepMetadata === undefined ?
      false : stringToBool(__opts.keepMetadata);
    const create = __opts.create === undefined ?
      false : stringToBool(__opts.create);
    const prompt = __opts.prompt === undefined ?
      false: stringToBool(__opts.prompt);

    if (prompt) {
      // Metadata is not yet supported for local directories
      // name and prompt options cannot be used together
      // create makes no sense with prompt
      if (keepMetadata || __opts.name !== undefined || create)
        return constants.WASI_EINVAL;

      const { err, handle } = await getHostDirectoryHandle();
      if (err === constants.WASI_ESUCCESS)
        this.rootHandle = handle;
      else
        return err;
    } else if (__opts.name !== undefined) {
      this.rootHandle = await getTopLevelHandle(__opts.name, create);

      if (keepMetadata) {
        this.metadata = new MetadataCache(__opts.name, (path) => this.forget(path));
        await this.metadata.load();
        if ((await this.getStat("")) === undefined)
          this.setStat("", FsaDirectoryDescriptor.defaultFilestat);
      }
    } else {
      return constants.WASI_EINVAL;
    }

    if (keepMetadata) {
      const paths = await getStoredData(this.fifosKey());
      if (Array.isArray(paths)) paths.forEach((path) => this.addFifo(path.slice(this.metadata.label.length)));
    }

    return constants.WASI_ESUCCESS;
  }

  // It must not start with the name of the filesystem, like metadata paths do
  private fifosKey(): string {
    return `fifos:${this.metadata.label}`;
  }

  private async storeFifos(): Promise<void> {
    await setStoredData(
      this.fifosKey(),
      Object.keys(this.fifos).map((path) => this.metadataPath(path))
    );
  }

  private addFifo(path: string) {
    const fifo = new vfs.Fifo({
      ino: Number(getInodeRandom()),
      mode: vfs.DEFAULT_FILE_PERM,
      uid: 0,
      gid: 0,
    });
    createNamedFifo(fifo);
    this.fifos[path] = fifo;
  }

  // Only fifos are supported. They need metadata, because otherwise there is no
  // way to tell them from regular files later.
  async mknodat(
    desc: Descriptor | undefined,
    path: string,
    dev: number,
    _args: Object
  ): Promise<number> {
    if (dev >= 0) return constants.WASI_EINVAL;
    if (this.metadata === undefined) return constants.WASI_EPERM;
    if (desc !== undefined && !(desc instanceof FsaDirectoryDescriptor))
      return constants.WASI_EINVAL;

    const local = this.localPath(desc, path);
    const err = await this.checkNew(local);
    if (err !== constants.WASI_ESUCCESS) return err;
    try {
      await this.fileHandle(local, { create: true });
    } catch (e) {
      return this.getError(e, false);
    }
    this.setStat(local, this.createStat(constants.WASI_FILETYPE_UNKNOWN, 0));
    this.addFifo(local);
    await this.storeFifos();
    return constants.WASI_ESUCCESS;
  }

  // Remove metadata of files that do not exist
  async cleanup(): Promise<void> {
    // TODO: this should be callable using ioctl
    if (this.metadata === undefined) return;

    const clean = async (path: string): Promise<void> => {
      for (const [name, { filetype }] of await this.list(path)) {
        const child = `${path}/${name}`;
        const isDirectory = filetype === constants.WASI_FILETYPE_DIRECTORY;
        if (isDirectory) await clean(child);
        try {
          await (isDirectory ? this.directoryHandle(child) : this.fileHandle(child));
        } catch (_) {
          this.setStat(child, undefined);
        }
      }
    };
    await clean("");
  }
}
