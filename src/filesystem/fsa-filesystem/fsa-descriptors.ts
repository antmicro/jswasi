import * as constants from "../../constants.js";
import { msToNs } from "../../utils.js";
import {
  Fdflags,
  Rights,
  Timestamp,
  Filestat,
  Whence,
  Dirent,
  AbstractDescriptor,
  AbstractFileDescriptor,
  AbstractDirectoryDescriptor,
  getInodeRandom,
} from "../filesystem.js";
import { initMetadataPath, mapErr } from "./utils.js";
import { getStoredData, setStoredData } from "./metadata.js";
import { UserData, EventType, PollEvent } from "../../types.js";


interface FsaDescriptor extends AbstractDescriptor {
  handle: FileSystemHandle;
  metadataPath: string;
  keepMetadata: boolean;
}

// `mtim` is used only if it was set for this version of the file. The browser
// keeps the time of the last change, `modified` is a copy of it.
type StoredFilestat = Filestat & { modified?: number };

function initFsaDesc(
  desc: FsaDescriptor,
  fs_flags: Fdflags,
  fs_rights_base: Rights,
  fs_rights_inheriting: Rights,
  // There is no point in keeping metadata of local files mounted
  // in in the app in the indexedDB as the metadata would have to
  // be recursively applied and removed each mount/umount. Also,
  // filesystem access API doesn't provide access to all fields of
  // Filestat structure so in such cases, just return dummy metadata
  keepMetadata: boolean
) {
  desc.keepMetadata = keepMetadata;
  if (desc.keepMetadata) {
    desc.metadataPath = "";
  }
  desc.fdstat = {
    fs_flags,
    fs_rights_base,
    fs_rights_inheriting,
    fs_filetype: undefined,
  };
}

export async function initializeFsaDesc(desc: FsaDescriptor): Promise<void> {
  if (desc.keepMetadata && desc.metadataPath === "")
    desc.metadataPath = await initMetadataPath(desc.handle);
}

async function setFilestatTimesFsaDesc(
  desc: FsaDescriptor,
  atim: Timestamp,
  mtim: Timestamp,
  modified?: number
): Promise<number> {
  if (desc.keepMetadata) {
    let filestat = await getStoredData<StoredFilestat>(desc.metadataPath);

    if (atim !== undefined) filestat.atim = atim;
    if (mtim !== undefined) {
      filestat.mtim = mtim;
      filestat.modified = modified;
    }

    if (atim !== undefined || mtim !== undefined) {
      await setStoredData(desc.metadataPath, filestat);
    }
  }

  return constants.WASI_ESUCCESS;
}

export class FsaFileDescriptor
  extends AbstractFileDescriptor
  implements FsaDescriptor {
  // Filesystem access API doesn't support real symlinks so
  // assume that by default every file is a regular file
  static get defaultFilestat(): Filestat {
    return {
      dev: 1n,
      ino: getInodeRandom(),
      filetype: constants.WASI_FILETYPE_REGULAR_FILE,
      nlink: 1n,
      size: 0n,
      atim: 0n,
      mtim: 0n,
      ctim: 0n,
    };
  }
  metadataPath: string;
  keepMetadata: boolean;

  private cursor: bigint;
  // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
  // @ts-ignore
  private writer: FileSystemWritableFileStream;
  private file: File;

  constructor(
    public handle: FileSystemFileHandle,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    keepMetadata: boolean
  ) {
    super();
    this.cursor = 0n;
    initFsaDesc(
      this,
      fs_flags,
      fs_rights_base,
      fs_rights_inheriting,
      keepMetadata
    );
    this.file = undefined;
  }

  override async initialize(path: string): Promise<number> {
    const err = await super.initialize(path);
    if (err !== constants.WASI_ESUCCESS) return err;

    await initializeFsaDesc(this);

    const size = BigInt((await this.__getFile()).file?.size);
    let filetype;
    if (this.keepMetadata) {
      const filestat = await getStoredData(this.metadataPath);

      if (filestat == undefined) return constants.WASI_ENOENT;

      filetype = filestat.filetype;
    } else {
      filetype = FsaFileDescriptor.defaultFilestat.filetype;
    }

    this.fdstat.fs_filetype = filetype;
    if (this.fdstat.fs_flags & constants.WASI_FDFLAG_APPEND) this.cursor = size;

    return constants.WASI_ESUCCESS;
  }

  // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
  // @ts-ignore
  async getWriter(): Promise<FileSystemWritableFileStream> {
    if (!this.writer) {
      // @ts-ignore
      this.writer = await this.handle.createWritable({
        keepExistingData: true,
      });
    }
    return this.writer;
  }

  /**
   * Auxiliary function for getting a file from a handle and handling errors
   */
  private async __getFile(): Promise<{ err: number; file: File }> {
    if (!this.file) {
      try {
        const file = await this.handle.getFile();
        this.file = file;
        return { err: constants.WASI_ESUCCESS, file };
      } catch (_) {
        return { err: constants.WASI_EACCES, file: undefined };
      }
    }
    return { err: constants.WASI_ESUCCESS, file: this.file };
  }

  async read(len: number): Promise<{ err: number; buffer: ArrayBuffer }> {
    const { err, file } = await this.__getFile();
    if (err !== constants.WASI_ESUCCESS) {
      return { err, buffer: undefined };
    }

    const end = Number(this.cursor) + len;
    const buffer = await file
      .slice(Number(this.cursor), Number(end))
      .arrayBuffer();
    this.cursor += BigInt(buffer.byteLength);
    return {
      err: constants.WASI_ESUCCESS,
      buffer,
    };
  }

  async read_str(): Promise<{ err: number; content: string }> {
    const { err, file } = await this.__getFile();
    if (err !== constants.WASI_ESUCCESS) {
      return { err, content: undefined };
    }
    return { err: constants.WASI_ESUCCESS, content: await file.text() };
  }

  async pread(
    len: number,
    pos: bigint
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    const { err, file } = await this.__getFile();
    if (err !== constants.WASI_ESUCCESS) {
      return { err, buffer: undefined };
    }
    const start = Number(pos);
    return {
      err: constants.WASI_ESUCCESS,
      buffer: await file.slice(start, start + len).arrayBuffer(),
    };
  }

  async seek(
    offset: bigint,
    whence: Whence
  ): Promise<{ err: number; offset: bigint }> {
    const size = BigInt((await this.__getFile()).file?.size);
    switch (whence) {
      case constants.WASI_WHENCE_CUR:
        if (this.cursor + offset < 0n) {
          return { offset: this.cursor, err: constants.WASI_EINVAL };
        }
        this.cursor += offset;
        break;
      case constants.WASI_WHENCE_SET:
        if (offset < 0n) {
          return { offset: this.cursor, err: constants.WASI_EINVAL };
        }
        this.cursor = offset;
        break;
      case constants.WASI_WHENCE_END:
        if (size < -offset) {
          return { offset: this.cursor, err: constants.WASI_EINVAL };
        }
        this.cursor = size + offset;
        break;
      default:
        return { offset: this.cursor, err: constants.WASI_EINVAL };
    }
    return { err: constants.WASI_ESUCCESS, offset: this.cursor };
  }

  async setFilestatTimes(atim: Timestamp, mtim: Timestamp): Promise<number> {
    // The time is valid until the next change of the contents
    await this.flush();
    this.file = undefined;
    const modified = (await this.__getFile()).file?.lastModified;
    return setFilestatTimesFsaDesc(this, atim, mtim, modified);
  }

  async write(buffer: ArrayBuffer): Promise<{ err: number; written: bigint }> {
    await (
      await this.getWriter()
    ).write({
      type: "write",
      position: Number(this.cursor),
      data: buffer,
    });
    let written = BigInt(buffer.byteLength);
    this.cursor += written;
    return { err: constants.WASI_ESUCCESS, written };
  }

  async pwrite(
    buffer: ArrayBuffer,
    offset: bigint
  ): Promise<{ err: number; written: bigint }> {
    await (
      await this.getWriter()
    ).write({
      type: "write",
      position: Number(offset),
      data: buffer,
    });
    let written = BigInt(buffer.byteLength);
    return { err: constants.WASI_ESUCCESS, written };
  }

  async writableStream(): Promise<{ err: number; stream: WritableStream }> {
    return { err: constants.WASI_ESUCCESS, stream: await this.getWriter() };
  }

  async truncate(size: bigint): Promise<number> {
    try {
      await (
        await this.getWriter()
      ).write({ type: "truncate", size: Number(size) });
    } catch (e) {
      if (e instanceof DOMException) {
        return mapErr(e, false);
      }
      return constants.WASI_EINVAL;
    }
    await this.flush();
    // Get the file again next time, this one has the old contents
    this.file = undefined;
    return constants.WASI_ESUCCESS;
  }

  async arrayBuffer(): Promise<{ err: number; buffer: ArrayBuffer }> {
    let buffer = await (await this.handle.getFile()).arrayBuffer();
    return { err: constants.WASI_ESUCCESS, buffer };
  }

  async flush(): Promise<void> {
    if (this.writer) {
      const writer = this.writer;

      this.writer = null;
      // prevent other processes from closing the same descriptor
      // TODO: is mutex necessary here?
      try {
        await writer?.close();
      } catch (_) { }
    }
  }
  async close(): Promise<number> {
    await this.flush();
    return constants.WASI_ESUCCESS;
  }

  async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    let filestat: StoredFilestat | undefined = this.keepMetadata
      ? await getStoredData<StoredFilestat>(this.metadataPath)
      : FsaFileDescriptor.defaultFilestat;

    // TODO: revisit errno choice
    if (filestat === undefined)
      return { err: constants.WASI_ENOTRECOVERABLE, filestat: undefined };

    const { file } = await this.__getFile();
    const { modified, ...result } = filestat;
    result.size = BigInt(file?.size);
    if (file?.lastModified !== undefined) {
      result.ctim = msToNs(file.lastModified);
      if (modified !== file.lastModified) result.mtim = result.ctim;
      if (result.atim === 0n) result.atim = result.mtim;
    }
    return { err: constants.WASI_ESUCCESS, filestat: result };
  }

  // This function should not be async, in case the local file variable is not
  // present, this call might not resolve on time
  async addPollSub(
    userdata: UserData,
    eventType: EventType,
    _workerId: number
  ): Promise<PollEvent> {
    const nbytes = BigInt(
      this.file ? this.file.size : (await this.__getFile()).file.size
    );
    return {
      userdata,
      error: constants.WASI_ESUCCESS,
      eventType,
      nbytes,
    };
  }
}

export class FsaDirectoryDescriptor
  extends AbstractDirectoryDescriptor
  implements FsaDescriptor {
  metadataPath: string;
  keepMetadata: boolean;
  static get defaultFilestat(): Filestat {
    return {
      dev: 1n,
      ino: getInodeRandom(),
      filetype: constants.WASI_FILETYPE_DIRECTORY,
      nlink: 1n,
      size: 4096n,
      atim: 0n,
      mtim: 0n,
      ctim: 0n,
    };
  }
  private entries: Dirent[];

  constructor(
    public handle: FileSystemDirectoryHandle,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    keepMetadata: boolean
  ) {
    super();
    initFsaDesc(
      this,
      fs_flags,
      fs_rights_base,
      fs_rights_inheriting,
      keepMetadata
    );
    this.fdstat.fs_filetype = constants.WASI_FILETYPE_DIRECTORY;
    this.entries = [];
  }

  override async initialize(path: string): Promise<number> {
    const err = await super.initialize(path);
    if (err !== constants.WASI_ESUCCESS) return err;

    await initializeFsaDesc(this);

    return constants.WASI_ESUCCESS;
  }

  async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    if (this.keepMetadata) {
      const filestat = await getStoredData(this.metadataPath);
      if (filestat === undefined)
        return { err: constants.WASI_ENOTRECOVERABLE, filestat: undefined };
      return { err: constants.WASI_ESUCCESS, filestat };
    } else {
      return {
        err: constants.WASI_ESUCCESS,
        filestat: FsaDirectoryDescriptor.defaultFilestat,
      };
    }
  }

  async setFilestatTimes(atim: Timestamp, mtim: Timestamp): Promise<number> {
    return setFilestatTimesFsaDesc(this, atim, mtim);
  }

  async readdir(refresh: boolean): Promise<{ err: number; dirents: Dirent[] }> {
    let err = constants.WASI_ESUCCESS;
    if (refresh || this.entries.length === 0) {
      this.entries = [];
      var i = 1n;
      // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
      // @ts-ignore
      for await (const [name, handle] of this.handle.entries()) {
        if (name.endsWith(".crswap")) {
          continue;
        }

        let filestat;
        if (this.keepMetadata) {
          filestat = await getStoredData(`${this.metadataPath}/${name}`);
        } else {
          filestat =
            handle instanceof FileSystemDirectoryHandle
              ? FsaDirectoryDescriptor.defaultFilestat
              : FsaFileDescriptor.defaultFilestat;
        }

        // TODO: revisit errno choice
        if (filestat === undefined) {
          err = constants.WASI_ENOTRECOVERABLE;
        } else {
          this.entries.push({
            d_next: i++,
            d_ino: filestat.ino,
            name,
            d_type: filestat.filetype,
          });
        }
      }
    }
    return { err, dirents: this.entries };
  }
}
