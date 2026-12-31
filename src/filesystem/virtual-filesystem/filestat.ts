import { Filestat } from "../filesystem.js";
import * as constants from "../../constants.js";
import { msToNs } from "../../utils.js";
// @ts-ignore
import * as vfs from "../../third_party/vfs.js";

export function wasiFiletype(stat: vfs.Stat): number {
  switch (stat.mode & vfs.constants.S_IFMT) {
    case vfs.constants.S_IFREG:
      return constants.WASI_FILETYPE_REGULAR_FILE;
    case vfs.constants.S_IFDIR:
      return constants.WASI_FILETYPE_DIRECTORY;
    case vfs.constants.S_IFBLK:
      return constants.WASI_FILETYPE_BLOCK_DEVICE;
    case vfs.constants.S_IFCHR:
      return constants.WASI_FILETYPE_CHARACTER_DEVICE;
    case vfs.constants.S_IFLNK:
      return constants.WASI_FILETYPE_SYMBOLIC_LINK;
    case vfs.constants.S_IFIFO:
      return constants.WASI_FILETYPE_REGULAR_FILE;
    case vfs.constants.S_IFSOCK:
      // Posix doesn't include two filetypes for datagram and stream sockets
      return constants.WASI_FILETYPE_SOCKET_STREAM;
    default:
      return constants.WASI_FILETYPE_UNKNOWN;
  }
}

// Times set by programs are in nanoseconds, the others are of type Date
const toTimestamp = (time: Date | bigint): bigint =>
  typeof time === "bigint" ? time : msToNs(Number(time));

export function wasiFilestat(stat: vfs.Stat): Filestat {
  return {
    dev: BigInt(stat.dev),
    ino: BigInt(stat.ino),
    nlink: BigInt(stat.nlink),
    filetype: wasiFiletype(stat),
    size: BigInt(stat.size),
    atim: toTimestamp(stat.atime),
    mtim: toTimestamp(stat.mtime),
    ctim: toTimestamp(stat.ctime),
  };
}
