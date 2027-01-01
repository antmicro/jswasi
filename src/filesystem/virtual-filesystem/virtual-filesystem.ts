import {
  Filestat,
  Descriptor,
  AbstractDescriptor,
  AbstractFileDescriptor,
  AbstractDirectoryDescriptor,
  Filesystem,
  Rights,
  Fdflags,
  Timestamp,
  Whence,
  Dirent,
  OpenFlags,
  LookupFlags,
  FilesystemSpace,
} from "../filesystem.js";
import * as constants from "../../constants.js";
// @ts-ignore
import * as vfs from "../../third_party/vfs.js";
import { UserData, EventType, PollEvent } from "../../types.js";
import { wasiFiletype, wasiFilestat } from "./filestat.js";
import { createNamedFifo, isNamedFifo, openNamedFifo } from "./devices/named-fifo.js";

// The file is not registered as open, so its memory is released when it is
// deleted and no descriptor has it
const openFile = (iNode: vfs.File | vfs.Symlink): vfs.FileDescriptor =>
  new vfs.FileDescriptor(iNode, vfs.constants.O_RDWR);

export class VirtualFilesystem implements Filesystem {
  protected virtualFs: vfs.VirtualFS;

  constructor() {
    const __devMgr = new vfs.DeviceManager();
    const __inoMgr = new vfs.INodeManager(__devMgr);
    const [_, __rootDirIno] = __inoMgr.createINode(vfs.Directory, {});
    const __fdMgr = new vfs.FileDescriptorManager(__inoMgr);
    this.virtualFs = new vfs.VirtualFS(
      0o022,
      __rootDirIno,
      __devMgr,
      __inoMgr,
      __fdMgr
    );
  }

  fsname(): string {
    return "VirtualFilesystem";
  }

  getUsedMemory(): number {
    let used = 0;
    for (const inode of this.virtualFs._iNodeMgr._iNodes.values())
      if (inode instanceof vfs.File) used += inode.getData().byteLength;
    return used;
  }

  // Files are in memory, so all of the free memory is available
  async getSpace(freeMemory: number): Promise<FilesystemSpace> {
    return { total: this.getUsedMemory() + freeMemory, free: freeMemory };
  }

  async mkdirat(desc: Descriptor | undefined, path: string): Promise<number> {
    let navigated;
    let __desc;
    if (desc === undefined) {
      navigated = this.virtualFs._navigate(path, false);
    } else {
      if (desc instanceof VirtualFilesystemDirectoryDescriptor) {
        __desc = desc as VirtualFilesystemDirectoryDescriptor;
        navigated = this.virtualFs._navigateFrom(__desc.dir, path, false);
      } else {
        return constants.WASI_ENOTDIR;
      }
    }

    if (navigated.target) {
      return constants.WASI_EEXIST;
    }

    const [_, index] = this.virtualFs._iNodeMgr.createINode(vfs.Directory, {
      mode: vfs.DEFAULT_DIRECTORY_PERM,
      uid: 0,
      gid: 0,
      parent: navigated.dir._dir["."],
    });
    navigated.dir.addEntry(navigated.name, index);

    return constants.WASI_ESUCCESS;
  }

  async getFilestat(
    path: string
  ): Promise<{ err: number; filestat: Filestat }> {
    try {
      const __stat = this.virtualFs.statSync(path);
      return {
        err: constants.WASI_ESUCCESS,
        filestat: wasiFilestat(__stat),
      };
    } catch (e: vfs.VirtualFSError) {
      return {
        err: e.errno,
        filestat: undefined,
      };
    }
  }

  async unlinkat(
    desc: Descriptor | undefined,
    path: string,
    is_dir: boolean
  ): Promise<number> {
    try {
      let navigated;
      if (desc === undefined) {
        navigated = this.virtualFs._navigate(path, false);
      } else if (desc instanceof VirtualFilesystemDirectoryDescriptor) {
        navigated = this.virtualFs._navigateFrom(desc.dir, path, false);
      } else {
        return constants.WASI_EINVAL;
      }

      if (!navigated.target) {
        return constants.WASI_ENOENT;
      }

      if (is_dir) {
        if (!(navigated.target instanceof vfs.Directory)) {
          return constants.WASI_ENOTDIR;
        }
        const entriesIter = navigated.target.getEntries();
        for (const [name] of entriesIter) {
          if (name !== '.' && name !== '..') {
            return constants.WASI_ENOTEMPTY;
          }
        }
      }

      navigated.dir.deleteEntry(navigated.name);
      return constants.WASI_ESUCCESS;
    } catch (e: vfs.VirtualFSError) {
      return e.errno;
    }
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
    try {
      const navigated = this.virtualFs._navigate(path, false);
      if (navigated.target) {
        let err: number, index: number;
        if (navigated.remaining) {
          err = constants.WASI_ENOTDIR;
          // navigated.remaining doesn't include leading slash, hence -1
          index = path.length - navigated.remaining.length - 1;
        } else {
          index = -1;
          if (isNamedFifo(navigated.target))
            return openNamedFifo(
              navigated.target, oflags, fs_rights_base, fs_rights_inheriting, fdflags
            );
          if (oflags & constants.WASI_O_CREAT && oflags & constants.WASI_O_EXCL) {
            err = constants.WASI_EEXIST;
          } else if (navigated.target instanceof vfs.Directory && oflags & constants.WASI_O_CREAT) {
            err = constants.WASI_EISDIR;
          } else {
            err = constants.WASI_ESUCCESS;
          }
        }
        let desc;
        if (navigated.target instanceof vfs.Directory) {
          desc = new VirtualFilesystemDirectoryDescriptor(
            fdflags,
            fs_rights_base,
            fs_rights_inheriting,
            navigated.target,
            this.virtualFs._iNodeMgr
          );
        } else {
          // The caller follows a symlink and checks its target
          const isFollowed =
            dirflags & constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW &&
            navigated.target instanceof vfs.Symlink;
          if (
            (navigated.target instanceof vfs.File ||
              navigated.target instanceof vfs.Symlink) &&
            (isFollowed || !(oflags & constants.WASI_O_DIRECTORY))
          ) {
            desc = new VirtualFilesystemFileDescriptor(
              fdflags,
              fs_rights_base,
              fs_rights_inheriting,
              openFile(navigated.target)
            );
          } else {
            desc = new VirtualFilesystemDirectoryDescriptor(
              fdflags,
              fs_rights_base,
              fs_rights_inheriting,
              navigated.dir,
              this.virtualFs._iNodeMgr
            );
            if (oflags & constants.WASI_O_DIRECTORY) {
              err = constants.WASI_ENOTDIR;
            } else if (navigated.target instanceof vfs.CharacterDev || navigated.target instanceof vfs.Fifo) {
              err = constants.WASI_ENODEV;
            }
          }
        }
        return { err, index, desc };
      } else if (oflags & constants.WASI_O_CREAT && !navigated.remaining) {
        let [target, index] = this.virtualFs._iNodeMgr.createINode(vfs.File, {
          mode: vfs.DEFAULT_FILE_PERM,
          uid: 0,
          gid: 0,
        });
        navigated.dir.addEntry(navigated.name, index);
        return {
          err: constants.WASI_ESUCCESS,
          index: -1,
          desc: new VirtualFilesystemFileDescriptor(
            fdflags,
            fs_rights_base,
            fs_rights_inheriting,
            openFile(target)
          ),
        };
      } else {
        return {
          err: constants.WASI_ENOENT,
          index: -1,
          desc: new VirtualFilesystemDirectoryDescriptor(
            fdflags,
            fs_rights_base,
            fs_rights_inheriting,
            navigated.dir,
            this.virtualFs._iNodeMgr
          ),
        };
      }
    } catch (e: vfs.VirtualFSError) {
      return {
        err: e.errno === 4 ? constants.WASI_ENOTDIR : e.errno,
        index: -1,
        desc: undefined,
      };
    }
  }

  async renameat(
    oldDesc: Descriptor | undefined,
    oldPath: string,
    newDesc: Descriptor | undefined,
    newPath: string
  ): Promise<number> {
    let oldNavigated;
    let __oldDesc;
    if (oldDesc === undefined) {
      oldNavigated = this.virtualFs._navigate(oldPath, false);
    } else {
      if (oldDesc instanceof VirtualFilesystemDirectoryDescriptor) {
        __oldDesc = oldDesc as VirtualFilesystemDirectoryDescriptor;
        oldNavigated = this.virtualFs._navigateFrom(
          __oldDesc.dir,
          oldPath,
          false
        );
      } else {
        return constants.WASI_EINVAL;
      }
    }

    let newNavigated;
    let __newDesc;
    if (newDesc === undefined) {
      newNavigated = this.virtualFs._navigate(newPath, false);
    } else {
      if (newDesc instanceof VirtualFilesystemDirectoryDescriptor) {
        __newDesc = newDesc as VirtualFilesystemDirectoryDescriptor;
        newNavigated = this.virtualFs._navigateFrom(
          __newDesc.dir,
          newPath,
          false
        );
      } else {
        return constants.WASI_EINVAL;
      }
    }

    if (!oldNavigated.target) {
      return constants.WASI_ENOENT;
    }

    if (!newNavigated.target) {
      if (newNavigated.remaining.length !== 0) {
        return constants.WASI_ENOENT;
      }
    } else {
      if (oldNavigated.target === newNavigated.target) {
        return constants.WASI_ESUCCESS;
      }
      const targetIndex = newNavigated.dir.getEntryIndex(newNavigated.name);
      newNavigated.dir.deleteEntry(newNavigated.name, targetIndex);
    }

    const index = oldNavigated.dir.getEntryIndex(oldNavigated.name);
    newNavigated.dir.addEntry(newNavigated.name, index);
    oldNavigated.dir.deleteEntry(oldNavigated.name, index);
    return constants.WASI_ESUCCESS;
  }

  async symlinkat(
    target: string,
    desc: Descriptor | undefined,
    linkpath: string
  ): Promise<number> {
    let navigated;
    let __desc;
    if (desc === undefined) {
      navigated = this.virtualFs._navigate(linkpath, false);
    } else {
      if (desc instanceof VirtualFilesystemDirectoryDescriptor) {
        __desc = desc as VirtualFilesystemDirectoryDescriptor;
        navigated = this.virtualFs._navigateFrom(__desc.dir, linkpath, false);
      } else {
        return constants.WASI_EINVAL;
      }
    }

    if (navigated.target) {
      return constants.WASI_EEXIST;
    }

    const [_, index] = this.virtualFs._iNodeMgr.createINode(vfs.Symlink, {
      mode: vfs.DEFAULT_SYMLINK_PERM,
      uid: 0,
      gid: 0,
      link: target,
    });
    navigated.dir.addEntry(navigated.name, index);
    return constants.WASI_ESUCCESS;
  }

  async initialize(_opts: Object): Promise<number> {
    return constants.WASI_ESUCCESS;
  }

  // Devices exist only in the device filesystem
  async mknodat(
    desc: Descriptor | undefined,
    path: string,
    dev: number,
    _args: Object
  ): Promise<number> {
    if (dev >= 0) return constants.WASI_EINVAL;
    if (
      desc !== undefined &&
      !(desc instanceof VirtualFilesystemDirectoryDescriptor)
    )
      return constants.WASI_EINVAL;

    const navigated =
      desc === undefined
        ? this.virtualFs._navigate(path, false)
        : this.virtualFs._navigateFrom(
            (desc as VirtualFilesystemDirectoryDescriptor).dir,
            path,
            false
          );
    if (navigated.target) return constants.WASI_EEXIST;

    const [fifo, index] = this.virtualFs._iNodeMgr.createINode(vfs.Fifo, {
      mode: vfs.DEFAULT_FILE_PERM,
      uid: 0,
      gid: 0,
    });
    createNamedFifo(fifo);
    navigated.dir.addEntry(path, index);
    return constants.WASI_ESUCCESS;
  }
}

export interface VirtualFilesystemDescriptor extends AbstractDescriptor {}

function initVirtualDesc(
  desc: VirtualFilesystemDescriptor,
  fs_flags: Fdflags,
  fs_rights_base: Rights,
  fs_rights_inheriting: Rights,
  stat: vfs.Stat
) {
  desc.fdstat = {
    fs_flags,
    fs_rights_base,
    fs_rights_inheriting,
    fs_filetype: wasiFiletype(stat),
  };
}

class VirtualFilesystemWritableFileStream extends WritableStream {
  constructor(fd: VirtualFilesystemFileDescriptor) {
    super({
      async write(chunk: any) {
        await fd.write(chunk.buffer);
        new WritableStream();
      },
    });
  }
}

class VirtualFilesystemFileDescriptor
  extends AbstractFileDescriptor
  implements VirtualFilesystemDescriptor
{
  private cursor: number;

  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    private desc: vfs.FileDescriptor
  ) {
    super();
    initVirtualDesc(
      this,
      fs_flags,
      fs_rights_base,
      fs_rights_inheriting,
      desc._iNode.getMetadata()
    );
    if (
      fs_flags & constants.WASI_FDFLAG_APPEND &&
      this.fdstat.fs_filetype !== constants.WASI_FILETYPE_SYMBOLIC_LINK
    ) {
      this.cursor = desc._iNode._data.byteLength;
    } else {
      this.cursor = 0;
    }
  }

  async arrayBuffer(): Promise<{ err: number; buffer: ArrayBuffer }> {
    return {
      err: constants.WASI_ESUCCESS,
      buffer: this.desc._iNode._data,
    };
  }

  async pread(
    len: number,
    pos: bigint
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    return {
      err: constants.WASI_ESUCCESS,
      buffer: this.desc._iNode._data.slice(Number(pos), len + Number(pos)),
    };
  }

  async read(len: number): Promise<{ err: number; buffer: ArrayBuffer }> {
    const buffer = this.desc._iNode._data.slice(this.cursor, this.cursor + len);
    this.cursor += buffer.byteLength;

    return {
      err: constants.WASI_ESUCCESS,
      buffer,
    };
  }

  async read_str(): Promise<{ err: number; content: string }> {
    let content: string;
    if (this.fdstat.fs_filetype === constants.WASI_FILETYPE_REGULAR_FILE) {
      content = new TextDecoder().decode(this.desc._iNode._data);
    } else {
      content = this.desc._iNode._link;
    }
    return {
      err: constants.WASI_ESUCCESS,
      content,
    };
  }

  private setModified() {
    const now = new Date();
    this.desc._iNode._metadata.mtime = now;
    this.desc._iNode._metadata.ctime = now;
  }

  async write(buffer: ArrayBuffer): Promise<{ err: number; written: bigint }> {
    try {
      // Another descriptor can also append to the file
      if (this.fdstat.fs_flags & constants.WASI_FDFLAG_APPEND)
        this.cursor = this.desc._iNode._data.byteLength;
      const written = await this.desc._iNode.write(buffer, this.cursor);
      this.cursor += written;
      this.setModified();
      return {
        err: constants.WASI_ESUCCESS,
        written: BigInt(written),
      };
    } catch (e: vfs.VirtualFSError) {
      return { err: e.errno, written: 0n };
    }
  }

  async pwrite(
    buffer: ArrayBuffer,
    offset: bigint
  ): Promise<{ err: number; written: bigint }> {
    try {
      const written = await this.desc._iNode.write(buffer, Number(offset));
      this.setModified();
      return {
        err: constants.WASI_ESUCCESS,
        written: BigInt(written),
      };
    } catch (e: vfs.VirtualFSError) {
      return { err: e.errno, written: 0n };
    }
  }

  async seek(
    offset: bigint,
    whence: Whence
  ): Promise<{ err: number; offset: bigint }> {
    let size;
    if (this.fdstat.fs_filetype === constants.WASI_FILETYPE_SYMBOLIC_LINK) {
      size = BigInt((await this.desc._iNode._link).length);
    } else {
      size = BigInt((await this.desc._iNode._data).byteLength);
    }
    switch (whence) {
      case constants.WASI_WHENCE_CUR:
        if (this.cursor + Number(offset) < 0n) {
          return { offset: BigInt(this.cursor), err: constants.WASI_EINVAL };
        }
        this.cursor += Number(offset);
        break;
      case constants.WASI_WHENCE_SET:
        if (offset < 0n) {
          return { offset: BigInt(this.cursor), err: constants.WASI_EINVAL };
        }
        this.cursor = Number(offset);
        break;
      case constants.WASI_WHENCE_END:
        if (size < -offset) {
          return { offset: BigInt(this.cursor), err: constants.WASI_EINVAL };
        }
        this.cursor = Number(size + offset);
        break;
      default:
        return { offset: BigInt(this.cursor), err: constants.WASI_EINVAL };
    }
    return { err: constants.WASI_ESUCCESS, offset: BigInt(this.cursor) };
  }

  async truncate(size: bigint): Promise<number> {
    this.desc._iNode.truncate(Number(size));
    this.setModified();
    return constants.WASI_ESUCCESS;
  }

  async writableStream(): Promise<{
    err: number;
    stream: WritableStream;
  }> {
    try {
      return {
        err: constants.WASI_ESUCCESS,
        stream: new VirtualFilesystemWritableFileStream(this),
      };
    } catch (e: vfs.VirtualFSError) {
      return e.errno;
    }
  }

  async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    return {
      err: constants.WASI_ESUCCESS,
      filestat: wasiFilestat(this.desc._iNode.getMetadata()),
    };
  }

  async setFilestatTimes(atim?: Timestamp, mtim?: Timestamp): Promise<number> {
    if (mtim !== undefined) this.desc._iNode._metadata.mtime = mtim;
    if (atim !== undefined) this.desc._iNode._metadata.atime = atim;
    return constants.WASI_ESUCCESS;
  }

  async close(): Promise<number> {
    return constants.WASI_ESUCCESS;
  }

  addPollSub(
    userdata: UserData,
    eventType: EventType,
    _workerId: number
  ): Promise<PollEvent> {
    return Promise.resolve({
      userdata,
      eventType,
      error: constants.WASI_ESUCCESS,
      nbytes: BigInt(this.desc._iNode._data.byteLength),
    });
  }
}

export class VirtualFilesystemDirectoryDescriptor
  extends AbstractDirectoryDescriptor
  implements VirtualFilesystemDescriptor
{
  private dirents: Dirent[];

  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    public dir: vfs.Directory,
    private inodeMgr: vfs.INodeManager
  ) {
    super();
    initVirtualDesc(
      this,
      fs_flags,
      fs_rights_base,
      fs_rights_inheriting,
      dir.getMetadata()
    );
    this.dirents = undefined;
  }

  async readdir(refresh: boolean): Promise<{
    err: number;
    dirents: Dirent[];
  }> {
    try {
      if (this.dirents === undefined || refresh) {
        this.dirents = (Array.from(this.dir._dir) as [string, number][])
          .filter(([name, _inode]: [string, number]) => {
            return name !== "." && name !== "..";
          })
          .map(([name, inode]: [string, number], index: number) => {
            return {
              d_next: BigInt(index + 1),
              d_ino: BigInt(inode),
              name: name,
              d_type: wasiFiletype(this.inodeMgr.getINode(inode).getMetadata()),
            };
          });
      }
      return {
        err: constants.WASI_ESUCCESS,
        dirents: this.dirents,
      };
    } catch (e: vfs.VirtualFSError) {
      return {
        err: e.errno,
        dirents: [],
      };
    }
  }

  async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    return {
      err: constants.WASI_ESUCCESS,
      filestat: wasiFilestat(this.dir.getMetadata()),
    };
  }

  async setFilestatTimes(atim?: Timestamp, mtim?: Timestamp): Promise<number> {
    if (mtim !== undefined) this.dir._metadata.mtime = mtim;
    if (atim !== undefined) this.dir._metadata.atime = atim;
    return constants.WASI_ESUCCESS;
  }
}
