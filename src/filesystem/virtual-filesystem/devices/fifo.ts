import * as constants from "../../../constants.js";

import { AbstractVirtualDeviceDescriptor } from "./abstract-device-descriptor.js";
import { VirtualFilesystemDescriptor } from "../virtual-filesystem.js";
import { UserData, EventType, PollEvent } from "../../../types.js";

import { Fdflags, Rights, Whence } from "../../filesystem.js";

// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

export const enum fifoMode {
  // only the kernelspace can open the fifo for writing
  KERN_W = 0,
  // only the kernelspace can open the fifo for reading
  KERN_R = 1,
  // the fifo will be removed once all readers and writers close their descriptors and there is no data left to read
  CLOSERM = 2,
  // the fifo has a limited capacity, so writes can block, and writing to it fails
  // with EPIPE after all readers close it. Otherwise, writes always succeed.
  PIPE = 3,
};

// A positive value of n tells that n processes currently use the fifo
export const enum fifoPeerState {
  CLOSED = 0,
  NOT_OPENED = -1,
};

const PIPE_BUF = 4096;
// The number of the terminal request, programs also use it for pipes
export const FIONREAD = 0x1b;

// Open calls on the fifo descriptor are nonblocking, data can be written
// to a fifo descriptor even if there are no readable descriptors open at
// the time.
export class FifoDescriptor
  extends AbstractVirtualDeviceDescriptor
  implements VirtualFilesystemDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.Fifo,
    protected remover: () => void
  ) {
    super(
      fs_flags,
      fs_rights_base,
      fs_rights_inheriting,
      ino,
    );

    if ((fs_rights_base & constants.WASI_RIGHT_FD_WRITE) !== 0n) {
      if (this.ino.writer === fifoPeerState.NOT_OPENED)
        this.ino.writer = 1;
      else
        this.ino.writer++;
    }
    if ((fs_rights_base & constants.WASI_RIGHT_FD_READ) !== 0n) {
      if (this.ino.reader === fifoPeerState.NOT_OPENED)
        this.ino.reader = 1;
      else
        this.ino.reader++;
    }
  }

  isatty(): boolean {
    return false;
  }

  override interrupt(workerId: number): void {
    this.ino.interrupt(workerId);
  }

  override async read(
    len: number,
    workerId?: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    if (
      (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) !== 0 &&
      this.ino.messages.length === 0 &&
      this.ino.writer !== fifoPeerState.CLOSED
    )
      return { err: constants.WASI_EAGAIN, buffer: new ArrayBuffer(0) };

    let buf = await this.ino.read(len, workerId);

    if (buf === null)
      return { err: constants.WASI_EINTR, buffer: new ArrayBuffer(0) };

    return {
      err: constants.WASI_ESUCCESS,
      buffer: buf,
    };
  }

  override async write(
    buffer: ArrayBuffer,
    workerId?: number
  ): Promise<{ err: number; written: bigint }> {
    if (
      (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) !== 0 &&
      this.ino.reader !== fifoPeerState.CLOSED &&
      !this.ino.hasSpace(buffer.byteLength)
    ) {
      // Small writes are atomic
      const free = this.ino.freeSpace();
      if (buffer.byteLength <= PIPE_BUF || free === 0)
        return { err: constants.WASI_EAGAIN, written: 0n };
      buffer = buffer.slice(0, free);
    }

    const result = await this.ino.write(buffer, workerId);
    if (result === null) return { err: constants.WASI_EINTR, written: 0n };
    if (!result) return { err: constants.WASI_EPIPE, written: 0n };

    return {
      err: constants.WASI_ESUCCESS,
      written: BigInt(buffer.byteLength)
    };
  }

  override async addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    let nbytes = 0n;
    if (eventType === constants.WASI_EVENTTYPE_FD_WRITE)
      await this.ino.waitForSpace();
    else
      nbytes = BigInt(await this.ino.addPollSub(workerId));

    return {
      userdata,
      error: constants.WASI_ESUCCESS,
      eventType,
      nbytes,
    };
  }

  override async ioctl(request: number, buf?: Uint8Array): Promise<number> {
    if (request === FIONREAD && buf?.byteLength >= 4) {
      new DataView(buf.buffer, buf.byteOffset, 4).setInt32(0, this.ino.buffered, true);
      return constants.WASI_ESUCCESS;
    }
    // The major number of the request is not known here. Requests of other
    // devices, for instance terminals, have different numbers or bigger arguments.
    if (
      request > fifoMode.PIPE ||
      buf === undefined ||
      buf.byteLength === 0 ||
      buf.byteLength > 4
    )
      return constants.WASI_ENOTTY;

    this.ino.setMode(request, buf[0] !== 0);
    return Promise.resolve(constants.WASI_ESUCCESS);
  }

  override close(): Promise<number> {
    if ((this.fdstat.fs_rights_base & constants.WASI_RIGHT_FD_WRITE) !== 0n) {
      this.ino.writer--;
      if (this.ino.writer === 0)
        this.ino.sendEof();
    }
    if ((this.fdstat.fs_rights_base & constants.WASI_RIGHT_FD_READ) !== 0n) {
      this.ino.reader--;
      if (this.ino.reader === fifoPeerState.CLOSED)
        this.ino.sendHangup();
    }

    if (this.ino.isCloserm()
      && this.ino.writer === fifoPeerState.CLOSED
      && this.ino.reader === fifoPeerState.CLOSED
    ) {
      this.remover();
    }

    return Promise.resolve(constants.WASI_ESUCCESS);
  }

  override duplicateFd() {
    if ((this.fdstat.fs_rights_base & constants.WASI_RIGHT_FD_WRITE) !== 0n)
      this.ino.writer++;
    if ((this.fdstat.fs_rights_base & constants.WASI_RIGHT_FD_READ) !== 0n)
      this.ino.reader++;
  }

  override async seek(
    _offset: bigint,
    _whence: Whence,
  ): Promise<{ err: number; offset: bigint }> {
        return { err: constants.WASI_ESPIPE, offset: -1n }
  }
}
