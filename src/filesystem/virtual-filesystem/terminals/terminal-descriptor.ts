import * as termios from "./termios.js";
import { AbstractTermiosTerminal, ioctlRequests } from "./terminal.js";
import { AbstractVirtualDeviceDescriptor } from "../devices/abstract-device-descriptor.js";
import { Fdflags, Rights } from "../../filesystem.js";
import { UserData, EventType, PollEvent } from "../../../types.js";
import * as constants from "../../../constants.js";
import ProcessManager from "../../../process-manager.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

// Types of ioctl requests for the Linux console
export const KEYBOARD_REQUEST = 0x4b;
export const VT_REQUEST = 0x56;

// Reads and settings are the same for all terminals
export abstract class TerminalDescriptor extends AbstractVirtualDeviceDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    readonly terminal: AbstractTermiosTerminal,
    protected processManager: ProcessManager
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino);
  }

  isatty(): boolean {
    return true;
  }

  override async read(
    len: number,
    workerId: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    if (this.processManager.stopBackgroundReader(workerId, this.terminal))
      return { err: constants.WASI_EINTR, buffer: new ArrayBuffer(0) };

    if (this.terminal.dataForUser() > 0) {
      return {
        err: constants.WASI_ESUCCESS,
        buffer: this.terminal.readToUser(len),
      };
    } else if (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) {
      return {
        err: constants.WASI_EAGAIN,
        buffer: new ArrayBuffer(0),
      };
    } else {
      // Return custom promise which is resolved in onTerminalInput hterm callback
      return new Promise<{ err: number; buffer: ArrayBuffer }>((resolve) => {
        this.terminal.bufRequestQueue.push({
          len,
          pid: workerId,
          resolve,
        });
      });
    }
  }

  override interrupt(workerId: number): void {
    this.terminal.interruptReads(workerId);
  }

  override async ioctl(
    request: number,
    buf: Uint8Array,
    workerId?: number,
    type?: number
  ): Promise<number> {
    // Requests for the Linux console have the same numbers as others
    if (type === KEYBOARD_REQUEST || type === VT_REQUEST) return constants.WASI_ENOTTY;

    let err = constants.WASI_ENOBUFS;

    switch (request) {
      case ioctlRequests.TCGETS: {
        if (buf.byteLength < termios.TERMIOS_SIZE) break;

        const view = new DataView(buf.buffer, buf.byteOffset, termios.TERMIOS_SIZE);

        view.setUint32(termios.C_IFLAG_OFFSET, this.terminal.termios.iFlag, true);
        view.setUint32(termios.C_OFLAG_OFFSET, this.terminal.termios.oFlag, true);
        view.setUint32(termios.C_CFLAG_OFFSET, this.terminal.termios.cFlag, true);
        view.setUint32(termios.C_LFLAG_OFFSET, this.terminal.termios.lFlag, true);
        view.setUint8(termios.C_LINE_OFFSET, 0);
        for (let i = 0; i < termios.NCCS; i++) {
          view.setUint8(termios.C_CC_OFFSET + i, this.terminal.termios.cc[i]);
        }
        view.setUint32(termios.ISPEED_OFFSET, termios.B38400, true);
        view.setUint32(termios.OSPEED_OFFSET, termios.B38400, true);

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TCSETS:
      case ioctlRequests.TCSETSW:
      case ioctlRequests.TCSETSF: {
        if (buf.byteLength < termios.TERMIOS_SIZE) break;

        const view = new DataView(buf.buffer, buf.byteOffset, termios.TERMIOS_SIZE);

        this.terminal.termios.iFlag = view.getUint32(termios.C_IFLAG_OFFSET, true);
        this.terminal.termios.oFlag = view.getUint32(termios.C_OFLAG_OFFSET, true);
        this.terminal.termios.cFlag = view.getUint32(termios.C_CFLAG_OFFSET, true);
        this.terminal.termios.lFlag = view.getUint32(termios.C_LFLAG_OFFSET, true);
        for (let i = 0; i < termios.NCCS; i++) {
          this.terminal.termios.cc[i] = view.getUint8(termios.C_CC_OFFSET + i);
        }

        // TODO: flush pending input for TCSETSF

        this.terminal.termiosChanged();

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCGPGRP: {
        if (buf.byteLength < 4) break;

        const pgid =
          this.terminal.foregroundGroup?.pgid ??
          this.processManager.processInfos[this.terminal.foregroundPid]?.pgid;
        if (pgid === undefined) {
          err = constants.WASI_ENOTTY;
          break;
        }

        new DataView(buf.buffer, buf.byteOffset, 4).setInt32(0, pgid, true);

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCSPGRP: {
        if (buf.byteLength < 4) break;

        if (workerId === undefined) {
          err = constants.WASI_EINVAL;
          break;
        }

        const pgid = new DataView(buf.buffer, buf.byteOffset, 4).getInt32(0, true);
        // A leader of a session without a terminal gets this one
        this.processManager.setControllingTerminal(workerId, this.terminal, true);
        this.terminal.foregroundGroup = { pgid, owner: workerId };

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCSCTTY: {
        err =
          workerId === undefined
            ? constants.WASI_EINVAL
            : this.processManager.setControllingTerminal(workerId, this.terminal);
        break;
      }
      case ioctlRequests.TIOCNOTTY: {
        err =
          workerId === undefined
            ? constants.WASI_EINVAL
            : this.processManager.dropControllingTerminal(workerId, this.terminal);
        break;
      }
      case ioctlRequests.FIONREAD: {
        if (buf.byteLength < 4) break;

        new DataView(buf.buffer, buf.byteOffset, 4).setInt32(
          0, this.terminal.dataForUser(), true
        );
        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCGWINSZ: {
        if (buf.byteLength < 8) break;

        const winsize = await this.terminal.getScreenSize();
        const __buf = new Uint16Array(buf.buffer, buf.byteOffset);

        __buf[0] = winsize.cellsHeight;
        __buf[1] = winsize.cellsWidth;
        __buf[2] = winsize.pxWidth;
        __buf[3] = winsize.pxHeight;

        err = constants.WASI_ESUCCESS;
        break;
      }
      default: {
        if (
          (ioctlRequests.TCGETS <= request && request <= ioctlRequests.FIOQSIZE) ||
          (ioctlRequests.TIOCGPTN <= request && request <= ioctlRequests.TIOCGEXCL) ||
          (ioctlRequests.FIOSETOWN <= request && request <= ioctlRequests.SIOCGSTAMPNS)
        ) {
          err = constants.WASI_ENOTSUP;
        } else {
          err = constants.WASI_EINVAL;
        }
        break;
      }
    }
    return err;
  }

  override addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    switch (eventType) {
      case constants.WASI_EVENTTYPE_FD_WRITE: {
        return Promise.resolve({
          userdata,
          error: constants.WASI_ESUCCESS,
          eventType,
          nbytes: 0n,
        });
      }
      case constants.WASI_EVENTTYPE_FD_READ: {
        if (this.terminal.dataForUser() === 0) {
          return new Promise((resolve: (event: PollEvent) => void) => {
            // A process waits in one poll at a time, forget the previous one
            this.terminal.subs = this.terminal.subs.filter(
              (sub) => sub.pid !== workerId || sub.userdata !== userdata
            );
            this.terminal.subs.push({
              pid: workerId,
              userdata,
              tag: eventType,
              resolve,
            });
          });
        }
        return Promise.resolve({
          userdata,
          error: constants.WASI_ESUCCESS,
          eventType,
          nbytes: BigInt(this.terminal.dataForUser()),
        });
      }
      default: {
        return Promise.resolve({
          userdata,
          error: constants.WASI_EINVAL,
          eventType,
          nbytes: 0n,
        });
      }
    }
  }
}
