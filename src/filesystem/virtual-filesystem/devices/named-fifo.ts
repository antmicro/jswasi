import * as constants from "../../../constants.js";
import {
  Descriptor,
  Fdflags,
  Filestat,
  OpenFlags,
  Rights,
  Timestamp,
} from "../../filesystem.js";
import { FifoDescriptor, fifoMode, fifoPeerState } from "./fifo.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

// Fifos outside of the device filesystem. They always behave like pipes, except
// that they can be used again after all readers or writers have closed them.

export function createNamedFifo(fifo: vfs.Fifo) {
  fifo.isNamed = true;
  fifo.setMode(fifoMode.PIPE, true);
}

export function isNamedFifo(node: any): boolean {
  return node instanceof vfs.Fifo && node.isNamed === true;
}

class NamedFifoDescriptor extends FifoDescriptor {
  // WASI does not have a type for fifos
  override async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    const { err, filestat } = await super.getFilestat();
    return {
      err,
      filestat: { ...filestat, filetype: constants.WASI_FILETYPE_UNKNOWN },
    };
  }

  override async setFilestatTimes(
    atim?: Timestamp,
    mtim?: Timestamp
  ): Promise<number> {
    if (atim !== undefined) this.ino._metadata.atime = atim;
    if (mtim !== undefined) this.ino._metadata.mtime = mtim;
    return constants.WASI_ESUCCESS;
  }
}

export function openNamedFifo(
  fifo: vfs.Fifo,
  oflags: OpenFlags,
  fs_rights_base: Rights,
  fs_rights_inheriting: Rights,
  fdflags: Fdflags
): { err: number; index: number; desc: Descriptor } {
  if (oflags & constants.WASI_O_DIRECTORY)
    return { err: constants.WASI_ENOTDIR, index: -1, desc: undefined };
  if (oflags & constants.WASI_O_CREAT && oflags & constants.WASI_O_EXCL)
    return { err: constants.WASI_EEXIST, index: -1, desc: undefined };

  // Open does not block, so a new reader waits for a writer in its first read.
  // It gets data that is left in the fifo.
  if (
    (fs_rights_base & constants.WASI_RIGHT_FD_READ) !== 0n &&
    fifo.writer === fifoPeerState.CLOSED &&
    fifo.buffered === 0
  )
    fifo.writer = fifoPeerState.NOT_OPENED;
  if (
    (fs_rights_base & constants.WASI_RIGHT_FD_WRITE) !== 0n &&
    fifo.reader === fifoPeerState.CLOSED
  )
    fifo.reader = fifoPeerState.NOT_OPENED;

  return {
    err: constants.WASI_ESUCCESS,
    index: -1,
    desc: new NamedFifoDescriptor(
      fdflags, fs_rights_base, fs_rights_inheriting, fifo, () => {}
    ),
  };
}
