import { DeviceDriver } from "../devices/driver-manager.js";
import * as termios from "./termios.js";
import { PollSub } from "../../filesystem.js";
import ProcessManager, { TTY } from "../../../process-manager.js";
import * as constants from "../../../constants.js";

// Ioctl magic numbers for terminal devices
export const enum ioctlRequests {
  TCGETS = 0x01,
  TCSETS = 0x02,
  TCSETSW = 0x03,
  TCSETSF = 0x04,
  TCGETA = 0x05,
  TCSETA = 0x06,
  TCSETAW = 0x07,
  TCSETAF = 0x08,
  TCSBRK = 0x09,
  TCXONC = 0x0a,
  TCFLSH = 0x0b,
  TIOCEXCL = 0x0c,
  TIOCNXCL = 0x0d,
  TIOCSCTTY = 0x0e,
  TIOCGPGRP = 0x0f,
  TIOCSPGRP = 0x10,
  TIOCOUTQ = 0x11,
  TIOCSTI = 0x12,
  TIOCGWINSZ = 0x13,
  TIOCSWINSZ = 0x14,
  TIOCMGET = 0x15,
  TIOCMBIS = 0x16,
  TIOCMBIC = 0x17,
  TIOCMSET = 0x18,
  TIOCGSOFTCAR = 0x19,
  TIOCSSOFTCAR = 0x1a,
  FIONREAD = 0x1b,
  TIOCINQ = 0x1b, // = FIONREAD
  TIOCLINUX = 0x1c,
  TIOCCONS = 0x1d,
  TIOCGSERIAL = 0x1e,
  TIOCSSERIAL = 0x1f,
  TIOCPKT = 0x20,
  FIONBIO = 0x21,
  TIOCNOTTY = 0x22,
  TIOCSETD = 0x23,
  TIOCGETD = 0x24,
  TCSBRKP = 0x25,
  TIOCSBRK = 0x27,
  TIOCCBRK = 0x28,
  TIOCGSID = 0x29,
  TIOCGRS485 = 0x2e,
  TIOCSRS485 = 0x2f,
  TIOCGPTN = 0x80045430,
  TIOCSPTLCK = 0x40045431,
  TIOCGDEV = 0x80045432,
  TCGETX = 0x32,
  TCSETX = 0x33,
  TCSETXF = 0x34,
  TCSETXW = 0x35,
  TIOCSIG = 0x40045436,
  TIOCVHANGUP = 0x37,
  TIOCGPKT = 0x80045438,
  TIOCGPTLCK = 0x80045439,
  TIOCGEXCL = 0x80045440,
  TIOCGPTPEER = 0x41,
  TIOCGISO7816 = 0x80285442,
  TIOCSISO7816 = 0xc0285443,

  FIONCLEX = 0x50,
  FIOCLEX = 0x51,
  FIOASYNC = 0x52,
  TIOCSERCONFIG = 0x53,
  TIOCSERGWILD = 0x54,
  TIOCSERSWILD = 0x55,
  TIOCGLCKTRMIOS = 0x56,
  TIOCSLCKTRMIOS = 0x57,
  TIOCSERGSTRUCT = 0x58,
  TIOCSERGETLSR = 0x59,
  TIOCSERGETMULTI = 0x5a,
  TIOCSERSETMULTI = 0x5b,

  TIOCMIWAIT = 0x5c,
  TIOCGICOUNT = 0x5d,
  FIOQSIZE = 0x60,

  TIOCM_LE = 0x001,
  TIOCM_DTR = 0x002,
  TIOCM_RTS = 0x004,
  TIOCM_ST = 0x008,
  TIOCM_SR = 0x010,
  TIOCM_CTS = 0x020,
  TIOCM_CAR = 0x040,
  TIOCM_RNG = 0x080,
  TIOCM_DSR = 0x100,
  TIOCM_CD = 0x040, // = TIOCM_CAR,
  TIOCM_RI = 0x080, // = TIOCM_RNG
  TIOCM_OUT1 = 0x2000,
  TIOCM_OUT2 = 0x4000,
  TIOCM_LOOP = 0x8000,

  FIOSETOWN = 0x8901,
  SIOCSPGRP = 0x8902,
  FIOGETOWN = 0x8903,
  SIOCGPGRP = 0x8904,
  SIOCATMARK = 0x8905,
  SIOCGSTAMP = 0x8906,
  SIOCGSTAMPNS = 0x8907,
}

const CONTROL_CHARS: termios.TcSpecialCharIndex[] = [
  termios.VINTR,
  termios.VQUIT,
  termios.VERASE,
  termios.VKILL,
  termios.VEOF,
  termios.VSTART,
  termios.VSTOP,
  termios.VSUSP,
];

export type Winsize = {
  cellsWidth: number;
  cellsHeight: number;
  pxWidth: number;
  pxHeight: number;
};

// Buffer request is enqueued each read call, once data is available,
// calling resolve resolves promise returned by the read call
export type BufferRequest = {
  len: number;
  pid: number;
  resolve: (ret: { err: number; buffer: ArrayBuffer }) => void;
};

// Interface for interacting with terminals mainatained by terminal
// device driver. One Terminal implementator instance is assigned to
// one minor number
export interface Terminal {
  // Number of the device
  tty: TTY;
  foregroundPid: number | null;
  // Process group set with TIOCSPGRP and the process that set it. As long as
  // it is null, only the process with foregroundPid is in the foreground.
  foregroundGroup: { pgid: number; owner: number } | null;
  bufRequestQueue: BufferRequest[];
  subs: PollSub[];

  getScreenSize(): Winsize;

  // process data from system before and expose it to user
  processTerminalInput(processManager: ProcessManager, data: String): void;

  // get len of data exposed to user
  dataForUser(): number;

  // obtain data that are exposed to user
  readToUser(len: number): ArrayBuffer;

  // called when the leader of the session terminates
  sessionEnded(processManager: ProcessManager): void;

  // process data from user and send to terminal
  sendTerminalOutput(data: String): String;
}

/*
 * This is an auxiliary class for managing the terminal user buffer.
 * It works by keeping an array of ArrayBuffers of constant lengths.
 * Pushing data to it moves the end cursor, indicating that there is
 * more data that can be read. Popping data from it moves the start
 * cursor which indicates that this data cannot be read again.
 * If the end cursor moves out of a buffer, another one is allocated,
 * if the begin cursor moves out of a buffer, it is discarded and the
 * cursor moves to the next buffer in the array
 */
export class TerminalBuffer {
  private start: number;
  private end: number;
  private buffers: ArrayBuffer[];

  constructor(private bufSize: number = 1<<16) {
    this.start = 0;
    this.end = 0;
    this.buffers = []
    this.getNewBuffer();
  }

  private getNewBuffer() {
    this.buffers.push(new ArrayBuffer(this.bufSize));
    this.end = 0;
  }

  private discardBuffer() {
    this.start = 0;

    if (this.buffers.length === 1)
      this.end = 0;

    this.buffers.shift();
  }

  push(data: string) {
    let readChars = 0;

    while (readChars < data.length) {
      if (this.end >= this.bufSize || this.buffers.length === 0)
        this.getNewBuffer();

      const __u8view = new Uint8Array(
        this.buffers[this.buffers.length - 1],
        this.end,
        this.bufSize - this.end
      );

      const { written, read } = new TextEncoder().encodeInto(
        data.slice(readChars),
        __u8view
      );

      readChars += read;
      this.end += written;

      // Data slice could not fill the buffer because the last character
      // consisted of more than 1 byte, the character needs to be split
      // between two buffers
      if (this.end < this.bufSize && readChars < data.length) {
        const encodedChar = new TextEncoder().encode(data[readChars]);
        const leftPart = this.bufSize - this.end;
        __u8view.set(encodedChar.slice(0, leftPart), this.end - __u8view.byteOffset);

        this.getNewBuffer();
        const __u8viewNew = new Uint8Array(
          this.buffers[this.buffers.length - 1],
          this.end,
          this.bufSize - this.end);

        __u8viewNew.set(encodedChar.slice(leftPart));

        readChars++;
        this.end += encodedChar.length - leftPart;
      }
    }
  }

  pushBytes(data: Uint8Array) {
    while (data.length > 0) {
      if (this.end >= this.bufSize || this.buffers.length === 0)
        this.getNewBuffer();

      const part = data.subarray(0, this.bufSize - this.end);
      new Uint8Array(this.buffers[this.buffers.length - 1], this.end).set(part);
      this.end += part.length;
      data = data.subarray(part.length);
    }
  }

  pop(buf: Uint8Array, len: number): number {
    let writtenBytes = 0;

    while (writtenBytes < len) {
      let length = len - writtenBytes;

      if (this.buffers.length === 1) {
        if (length > this.end - this.start)
          length = this.end - this.start
      } else {
        if (length > this.bufSize - this.start)
          length = this.bufSize - this.start;
      }

      if (length === 0)
        break;  // There is nothing left in buffers

      const __u8view = new Uint8Array(
        this.buffers[0],
        this.start,
        length
      );

      buf.set(__u8view, writtenBytes);

      this.start += length;
      writtenBytes += length;

      if (this.start >= this.bufSize)
        this.discardBuffer();
    }

    return writtenBytes;
  }

  length(): number {
    if (this.buffers.length <= 1) {
      return this.end - this.start
    } else {
      const fullBuffersLen = this.buffers.length > 2 ?
        (this.buffers.length - 2) * this.bufSize :
        0;
      return this.bufSize - this.start + this.end + fullBuffersLen;
    }
  }
}

export abstract class AbstractTermiosTerminal implements Terminal {
  public tty: TTY = null;
  public foregroundPid: number | null;
  public foregroundGroup: { pgid: number; owner: number } | null = null;
  public bufRequestQueue: BufferRequest[];
  public subs: PollSub[];

  public termios: termios.Termios;

  protected driverBuffer: string;
  protected driverBufferCursor: number;

  protected userBuffer: TerminalBuffer;

  constructor(termios: termios.Termios, userBufferSize: number = 1<<16) {
    this.bufRequestQueue = [];
    this.subs = [];
    this.termios = termios;
    this.driverBuffer = "";
    this.driverBufferCursor = 0;
    this.userBuffer = new TerminalBuffer(userBufferSize);
  }

  // prints data on the screen
  protected abstract printTerminal(data: string): void;

  // move cursor `n` positions right, both on screen and buffer
  protected moveCursorRight(shift: number): void {
    let __shift =
      shift >= this.driverBuffer.length - this.driverBufferCursor
        ? this.driverBuffer.length - this.driverBufferCursor
        : shift;

    if (__shift === 0) return;

    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      // CSI Ps C  Cursor Forward Ps Times (default = 1) (CUF)
      this.printTerminal(`\x1b[${__shift}C`);
    }
    this.driverBufferCursor += __shift;
  }

  // move cursor `n` positions left, both on screen and buffer
  protected moveCursorLeft(shift: number): void {
    let __shift =
      shift >= this.driverBufferCursor ? this.driverBufferCursor : shift;

    if (__shift === 0) return;

    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      // CSI Ps D  Cursor Backward Ps Times (default = 1) (CUB)
      this.printTerminal(`\x1b[${__shift}D`);
    }
    this.driverBufferCursor -= __shift;
  }

  // remove `n` chars to left, both on screen and buffer
  protected removeFromCursorToLeft(toRemove: number): void {
    let __toRemove =
      toRemove >= this.driverBufferCursor ? this.driverBufferCursor : toRemove;

    if (__toRemove === 0) return;

    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      // CSI Ps D  Cursor Backward Ps Times (default = 1) (CUB)
      // CSI Ps P  Delete Ps Character(s) (default = 1) (DCH)
      this.printTerminal(`\x1b[${__toRemove}D\x1b[${__toRemove}P`);
    }
    this.driverBuffer =
      this.driverBuffer.slice(0, this.driverBufferCursor - __toRemove) +
      this.driverBuffer.slice(this.driverBufferCursor);
    this.driverBufferCursor -= __toRemove;
  }

  // Give data to programs as it is
  protected pushBytes(processManager: ProcessManager, data: Uint8Array): void {
    this.userBuffer.pushBytes(data);
    this.resolveUserReadRequests(processManager);
    this.notifySubs();
  }

  // called after a program changes `termios`
  public termiosChanged(): void {}

  public sessionEnded(_processManager: ProcessManager): void {}

  public abstract getScreenSize(): Winsize;

  protected splitBuf(len: number): ArrayBuffer {
    const outBuf = new ArrayBuffer(len);
    const u8view = new Uint8Array(outBuf);
    const length = this.userBuffer.pop(u8view, len);

    return outBuf.slice(0, length);
  }

  protected detectBreakCondition(data: string): number {
    for (let i = 2; i < data.length; ++i) {
      if (data.charCodeAt(i) !== 0) {
        return i;
      }
    }

    return data.length;
  }

  protected stripOffBytes(data: string): string {
    let stripped = "";
    for (let i = 0; i < data.length; ++i) {
      let c = data.charCodeAt(i);
      stripped += String.fromCharCode(c & 0x7f)[0];
    }
    return stripped;
  }

  protected pushDriverInputBuffer(data: string): void {
    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      this.printTerminal(data);
    }
    this.driverBuffer =
      this.driverBuffer.slice(0, this.driverBufferCursor) +
      data +
      this.driverBuffer.slice(this.driverBufferCursor);
    this.driverBufferCursor += data.length;
  }

  protected pushNLDriverInputBuffer(): void {
    this.driverBuffer += "\n";
    if ((this.termios.lFlag & termios.ICANON) !== 0) {
      if (
        (this.termios.lFlag & termios.ECHO) !== 0 ||
        (this.termios.lFlag & termios.ECHONL) !== 0
      ) {
        this.printTerminal("\r\n");
      }
      this.flushDriverInputBuffer();
    }
  }

  protected flushDriverInputBuffer(): void {
    // Byte length of a string cannot greater than 3x its character length
    // see https://developer.mozilla.org/en-US/docs/Web/API/TextEncoder/encodeInto#buffer_sizing
    this.userBuffer.push(this.driverBuffer);
    this.driverBuffer = "";
    this.driverBufferCursor = 0;
  }

  protected resolveUserReadRequests(processManager: ProcessManager): void {
    if (this.userBuffer.length() !== 0) {
      // In case EOF arrives when line is not empty flush requests
      // until there are data in user buffer
      while (this.userBuffer.length() !== 0 && this.bufRequestQueue.length > 0) {
        let req = this.bufRequestQueue.shift();

        const buf = new ArrayBuffer(req.len);
        const u8view = new Uint8Array(buf);
        const __len = this.userBuffer.pop(u8view, req.len);

        req.resolve({
          err: constants.WASI_ESUCCESS,
          buffer: buf.slice(0, __len),
        });
      }
    } else {
      // Resolve all foreground process requests with empty buffers
      const foreground = processManager.foregroundProcesses(this);
      let foreground_reqs = this.bufRequestQueue.filter((req) =>
        foreground.includes(req.pid)
      );
      this.bufRequestQueue = this.bufRequestQueue.filter(
        (req) => !foreground.includes(req.pid)
      );
      foreground_reqs.forEach((req) =>
        req.resolve({
          err: constants.WASI_ESUCCESS,
          buffer: new ArrayBuffer(0),
        })
      );
    }
  }

  private controlCharIndex(code: number): termios.TcSpecialCharIndex {
    for (const index of CONTROL_CHARS) {
      const char = this.termios.cc[index];
      // 0 means that the control character is disabled
      if (char !== 0 && char === code) {
        return index;
      }
    }
    return -1;
  }

  private processControlChar(
    processManager: ProcessManager,
    index: termios.TcSpecialCharIndex,
    char: string
  ): void {
    const iFlag = this.termios.iFlag;
    const lFlag = this.termios.lFlag;

    switch (index) {
      case termios.VSTART:
      case termios.VSTOP: {
        if ((iFlag & termios.IXON) !== 0) {
          // ignore for now...
        } else {
          this.pushDriverInputBuffer(char);
        }
        break;
      }
      case termios.VINTR:
      case termios.VSUSP:
      case termios.VQUIT: {
        if ((lFlag & termios.ISIG) !== 0) {
          if (index === termios.VINTR) {
            for (const pid of processManager.foregroundProcesses(this)) {
              processManager.publishEvent(
                constants.WASI_EXT_EVENT_SIGINT,
                pid
              );
            }
          }
          // Processes without a shell that can continue them ignore it
          if (index === termios.VSUSP) {
            for (const pid of processManager.foregroundProcesses(this))
              processManager.sendSignal(pid, constants.WASI_SIGTSTP);
          }
          // ignore VQUIT for now...
        } else {
          this.pushDriverInputBuffer(char);
        }
        break;
      }
      // End of file
      case termios.VEOF: {
        if ((lFlag & termios.ICANON) !== 0) {
          this.flushDriverInputBuffer();
          this.resolveUserReadRequests(processManager);
        } else {
          this.pushDriverInputBuffer(char);
        }
        break;
      }
      // Remove line
      case termios.VKILL: {
        if ((lFlag & termios.ICANON) !== 0 && (lFlag & termios.ECHOK) !== 0) {
          // Remove all characters from driver buffer to the left from the cursor
          this.removeFromCursorToLeft(this.driverBufferCursor);
        } else {
          this.pushDriverInputBuffer(char);
        }
        break;
      }
      // Remove character
      case termios.VERASE: {
        if ((lFlag & termios.ICANON) !== 0 && (lFlag & termios.ECHOE) !== 0) {
          this.removeFromCursorToLeft(1);
        } else {
          this.pushDriverInputBuffer(char);
        }
        break;
      }
    }
  }

  public processTerminalInput(
    processManager: ProcessManager,
    data: string
  ): void {
    let iFlag = this.termios.iFlag;
    let cFlag = this.termios.cFlag;
    let lFlag = this.termios.lFlag;

    if ((cFlag & termios.CREAD) === 0) {
      // Discard input
      return;
    }

    if ((iFlag & termios.ISTRIP) !== 0) {
      data = this.stripOffBytes(data);
    }

    while (data.length > 0) {
      let code = data.charCodeAt(0);
      if (code === 0 && data.length > 1 && data.charCodeAt(1) === 0) {
        const breakOffset = this.detectBreakCondition(data);

        if ((iFlag & termios.IGNBRK) === 0) {
          // Do not ignore break condition
          if ((iFlag & termios.BRKINT) === 0) {
            if ((iFlag & termios.PARMRK) === 0) {
              this.driverBuffer += "\x00";
            } else {
              this.driverBuffer += "\xFF\x00\x00";
            }
          } else {
            this.flushDriverInputBuffer();
            // TODO: Send SIGINT to foreground process group
          }
        }

        data = data.slice(breakOffset);
        continue;
      }

      const index = this.controlCharIndex(code);
      if (index !== -1) {
        this.processControlChar(processManager, index, data[0]);
        data = data.slice(1);
        continue;
      }

      switch (code) {
        // 0x0a - LN
        case 0x0a: {
          if ((lFlag & termios.ICANON) !== 0) {
            if ((iFlag & termios.INLCR) !== 0) {
              if ((iFlag & termios.IGNCR) === 0) {
                if ((iFlag & termios.ICRNL) !== 0) {
                  this.pushNLDriverInputBuffer();
                } else {
                  this.pushDriverInputBuffer("\r");
                }
              }
            } else {
              this.pushNLDriverInputBuffer();
            }
          } else {
            this.pushNLDriverInputBuffer();
          }

          break;
        }
        // 0x0d - CR
        case 0x0d: {
          if ((lFlag & termios.ICANON) !== 0) {
            if ((iFlag & termios.IGNCR) === 0) {
              if ((iFlag & termios.ICRNL) !== 0) {
                this.pushNLDriverInputBuffer();
              } else {
                this.pushDriverInputBuffer("\r");
              }
            }
          } else {
            this.pushDriverInputBuffer("\r");
          }

          break;
        }
        // Start of escape sequence
        case 0x1b: {
          if ((lFlag & termios.ICANON) !== 0) {
            if (data[1] === "[") {
              switch (data[2]) {
                // Move cursor right
                case "C": {
                  this.moveCursorRight(1);
                  break;
                }
                // Move cursor left
                case "D": {
                  this.moveCursorLeft(1);
                  break;
                }
                default: {
                  break;
                }
              }
              // ignore rest of CSIs, for now...
              data = data.slice(3);
              continue;
            } else {
              // ignore, for now...
              data = data.slice(2);
              continue;
            }
          } else {
            this.pushDriverInputBuffer(data[0]);
          }

          break;
        }
        default: {
          // Keep both parts of a surrogate pair together
          const char = String.fromCodePoint(data.codePointAt(0));
          this.pushDriverInputBuffer(char);
          data = data.slice(char.length);
          continue;
        }
      }

      data = data.slice(1);
    }

    if ((lFlag & termios.ICANON) === 0) {
      this.flushDriverInputBuffer();
    }

    if (this.userBuffer.length() !== 0) {
      this.resolveUserReadRequests(processManager);
    }

    this.notifySubs();
  }

  private notifySubs(): void {
    if (this.userBuffer.length() !== 0) {
      for (const sub of this.subs) {
        sub.resolve({
          userdata: sub.userdata,
          error: constants.WASI_ESUCCESS,
          nbytes: BigInt(this.userBuffer.length()),
          eventType: constants.WASI_EVENTTYPE_FD_READ,
        });
      }
      this.subs.length = 0;
    }
  }

  // Remove read requests of a process that got a signal
  public interruptReads(pid: number): void {
    const interrupted = this.bufRequestQueue.filter((req) => req.pid === pid);
    this.bufRequestQueue = this.bufRequestQueue.filter((req) => req.pid !== pid);
    interrupted.forEach((req) =>
      req.resolve({ err: constants.WASI_EINTR, buffer: new ArrayBuffer(0) })
    );
  }

  public dataForUser(): number {
    return this.userBuffer.length();
  }

  public readToUser(len: number): ArrayBuffer {
    return this.splitBuf(len);
  }

  public sendTerminalOutput(data: string): string {
    if (
      (this.termios.oFlag & termios.OPOST) !== 0 &&
      (this.termios.oFlag & termios.ONLCR) !== 0) {
      data = data.replaceAll("\n", "\r\n");
    }
    this.printTerminal(data);

    return data;
  }
}

// Extended device driver interface for interacting with terminal
// device drivers
export interface TerminalDriver extends DeviceDriver {
  terminals: Record<number, Terminal>;
}
