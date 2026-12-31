import * as constants from "../../constants.js";
import { msToNs } from "../../utils.js";
import {
  Fdflags,
  Rights,
  Timestamp,
  Filestat,
  Whence,
  Dirent,
  AbstractFileDescriptor,
  AbstractDirectoryDescriptor,
  getInodeRandom,
} from "../filesystem.js";
import { mapErr } from "./utils.js";
import { FsaFile } from "./fsa-file.js";
import { StoredFilestat } from "./metadata-cache.js";
import { UserData, EventType, PollEvent } from "../../types.js";

export type FsaNode = {
  // Path in the filesystem, it starts with a separator
  path: string;
  // Undefined if the filesystem does not keep metadata. There is no point in
  // keeping it for local directories, and the browser does not provide all
  // fields of filestat, so such files have default values.
  getStat?: () => Promise<StoredFilestat | undefined>;
  setStat?: (stat: StoredFilestat) => void;
};

function getError(e: unknown): number {
  return e instanceof DOMException ? mapErr(e, false) : constants.WASI_EINVAL;
}

const createFilestat = (filetype: number, size: bigint): Filestat => ({
  dev: 1n,
  ino: getInodeRandom(),
  filetype,
  nlink: 1n,
  size,
  atim: 0n,
  mtim: 0n,
  ctim: 0n,
});

export class FsaFileDescriptor extends AbstractFileDescriptor {
  // Filesystem access API doesn't support real symlinks so
  // assume that by default every file is a regular file
  static get defaultFilestat(): Filestat {
    return createFilestat(constants.WASI_FILETYPE_REGULAR_FILE, 0n);
  }

  private cursor: number = 0;

  constructor(
    public node: FsaNode,
    // Size and time of a file that this descriptor has not opened
    private getPathInfo: () => Promise<{ size: number; modified: number }>,
    private getFile: () => FsaFile,
    fs_filetype: number,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights
  ) {
    super();
    this.fdstat = { fs_flags, fs_rights_base, fs_rights_inheriting, fs_filetype };
    // Programs can use an open file after it is deleted
    if (
      fs_filetype === constants.WASI_FILETYPE_REGULAR_FILE &&
      (fs_rights_base & (constants.WASI_RIGHT_FD_READ | constants.WASI_RIGHT_FD_WRITE)) !== 0n
    )
      this.file;
  }

  private __file: FsaFile | undefined;
  private get file(): FsaFile {
    this.__file ??= this.getFile();
    return this.__file;
  }

  // Undefined if this descriptor has not opened the file
  get openFile(): FsaFile | undefined {
    return this.__file;
  }

  private async getInfo(): Promise<{ size: number; modified: number }> {
    if (this.__file === undefined) return this.getPathInfo();
    await this.__file.load();
    return this.__file;
  }

  async pread(
    len: number,
    pos: bigint
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    try {
      const buffer = await this.file.read(Number(pos), len);
      return { err: constants.WASI_ESUCCESS, buffer };
    } catch (_) {
      return { err: constants.WASI_EACCES, buffer: new ArrayBuffer(0) };
    }
  }

  async read(len: number): Promise<{ err: number; buffer: ArrayBuffer }> {
    const result = await this.pread(len, BigInt(this.cursor));
    this.cursor += result.buffer.byteLength;
    return result;
  }

  async arrayBuffer(): Promise<{ err: number; buffer: ArrayBuffer }> {
    return this.pread(Infinity, 0n);
  }

  async read_str(): Promise<{ err: number; content: string }> {
    const stat = await this.node.getStat?.();
    if (stat?.target !== undefined)
      return { err: constants.WASI_ESUCCESS, content: stat.target };
    const { err, buffer } = await this.arrayBuffer();
    const content = new TextDecoder().decode(buffer);
    // Older versions did not store the target
    if (
      err === constants.WASI_ESUCCESS &&
      stat?.filetype === constants.WASI_FILETYPE_SYMBOLIC_LINK
    )
      this.node.setStat({ ...stat, target: content });
    return { err, content };
  }

  async seek(
    offset: bigint,
    whence: Whence
  ): Promise<{ err: number; offset: bigint }> {
    let start = 0;
    if (whence === constants.WASI_WHENCE_CUR) start = this.cursor;
    else if (whence === constants.WASI_WHENCE_END) start = (await this.getInfo()).size;
    else if (whence !== constants.WASI_WHENCE_SET)
      return { offset: BigInt(this.cursor), err: constants.WASI_EINVAL };

    const position = start + Number(offset);
    if (position < 0) return { offset: BigInt(this.cursor), err: constants.WASI_EINVAL };
    this.cursor = position;
    return { err: constants.WASI_ESUCCESS, offset: BigInt(position) };
  }

  private async writeAt(
    buffer: ArrayBuffer,
    position?: number
  ): Promise<{ err: number; written: bigint; end: number }> {
    try {
      const end = await this.file.write(buffer, position);
      return { err: constants.WASI_ESUCCESS, written: BigInt(buffer.byteLength), end };
    } catch (e) {
      return { err: getError(e), written: 0n, end: this.cursor };
    }
  }

  async write(buffer: ArrayBuffer): Promise<{ err: number; written: bigint }> {
    const isAppending = (this.fdstat.fs_flags & constants.WASI_FDFLAG_APPEND) !== 0;
    // The next write can start before this one is done
    const position = isAppending ? undefined : this.cursor;
    this.cursor += buffer.byteLength;
    const { err, written, end } = await this.writeAt(buffer, position);
    if (isAppending) this.cursor = end;
    return { err, written };
  }

  async pwrite(
    buffer: ArrayBuffer,
    offset: bigint
  ): Promise<{ err: number; written: bigint }> {
    const { err, written } = await this.writeAt(buffer, Number(offset));
    return { err, written };
  }

  async writableStream(): Promise<{ err: number; stream: WritableStream }> {
    const stream = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        const { err } = await this.write(chunk.slice().buffer as ArrayBuffer);
        if (err !== constants.WASI_ESUCCESS) throw new Error(`Write failed: ${err}`);
      },
      close: async () => {
        await this.file.flush();
      },
    });
    return { err: constants.WASI_ESUCCESS, stream };
  }

  async truncate(size: bigint): Promise<number> {
    try {
      await this.file.truncate(Number(size));
      return constants.WASI_ESUCCESS;
    } catch (e) {
      return getError(e);
    }
  }

  close(): Promise<number> {
    return this.sync();
  }

  async sync(): Promise<number> {
    try {
      await this.__file?.flush();
      return constants.WASI_ESUCCESS;
    } catch (e) {
      return getError(e);
    }
  }

  async setFilestatTimes(atim: Timestamp, mtim: Timestamp): Promise<number> {
    const stat = await this.node.getStat?.();
    if (stat === undefined) return constants.WASI_ESUCCESS;

    const result = { ...stat };
    if (atim !== undefined) result.atim = atim;
    if (mtim !== undefined) {
      // The time is valid until the next change of the contents
      if (stat.filetype === constants.WASI_FILETYPE_REGULAR_FILE) await this.file.flush();
      result.mtim = mtim;
      result.modified = (await this.getInfo()).modified;
    }
    this.node.setStat(result);
    return constants.WASI_ESUCCESS;
  }

  async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    const stat: StoredFilestat | undefined = this.node.getStat
      ? await this.node.getStat()
      : FsaFileDescriptor.defaultFilestat;
    // TODO: revisit errno choice
    if (stat === undefined)
      return { err: constants.WASI_ENOTRECOVERABLE, filestat: undefined };

    const { modified, target, ...filestat } = stat;
    if (target !== undefined) return { err: constants.WASI_ESUCCESS, filestat };
    try {
      const info = await this.getInfo();
      filestat.size = BigInt(info.size);
      filestat.ctim = msToNs(info.modified);
      if (modified !== info.modified) filestat.mtim = filestat.ctim;
      if (filestat.atim === 0n) filestat.atim = filestat.mtim;
      return { err: constants.WASI_ESUCCESS, filestat };
    } catch (e) {
      return { err: getError(e), filestat: undefined };
    }
  }

  async addPollSub(
    userdata: UserData,
    eventType: EventType,
    _workerId: number
  ): Promise<PollEvent> {
    return {
      userdata,
      error: constants.WASI_ESUCCESS,
      eventType,
      // Do not wait for the browser, it is not needed if the file is open
      nbytes: BigInt(this.__file?.size ?? 0),
    };
  }
}

export class FsaDirectoryDescriptor extends AbstractDirectoryDescriptor {
  static get defaultFilestat(): Filestat {
    return createFilestat(constants.WASI_FILETYPE_DIRECTORY, 4096n);
  }

  private entries: Dirent[] = [];

  constructor(
    public node: FsaNode,
    // Names of files and their attributes
    private list: () => Promise<[string, Filestat][]>,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights
  ) {
    super();
    this.fdstat = {
      fs_flags,
      fs_rights_base,
      fs_rights_inheriting,
      fs_filetype: constants.WASI_FILETYPE_DIRECTORY,
    };
  }

  async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    const filestat = this.node.getStat
      ? await this.node.getStat()
      : FsaDirectoryDescriptor.defaultFilestat;
    return filestat === undefined
      ? { err: constants.WASI_ENOTRECOVERABLE, filestat }
      : { err: constants.WASI_ESUCCESS, filestat };
  }

  async setFilestatTimes(atim: Timestamp, mtim: Timestamp): Promise<number> {
    const stat = await this.node.getStat?.();
    if (stat !== undefined)
      this.node.setStat({ ...stat, atim: atim ?? stat.atim, mtim: mtim ?? stat.mtim });
    return constants.WASI_ESUCCESS;
  }

  async readdir(refresh: boolean): Promise<{ err: number; dirents: Dirent[] }> {
    if (refresh || this.entries.length === 0) {
      try {
        this.entries = (await this.list()).map(([name, stat], i) => ({
          d_next: BigInt(i + 1),
          d_ino: stat.ino,
          name,
          d_type: stat.filetype,
        }));
      } catch (e) {
        return { err: getError(e), dirents: [] };
      }
    }
    return { err: constants.WASI_ESUCCESS, dirents: this.entries };
  }
}
