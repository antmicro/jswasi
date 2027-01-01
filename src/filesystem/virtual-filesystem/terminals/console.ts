import { AbstractTermiosTerminal, Winsize } from "./terminal.js";
import {
  KEYBOARD_REQUEST,
  TerminalDescriptor,
  VT_REQUEST,
} from "./terminal-descriptor.js";
import { DEFAULT_HTERM_TERMIOS } from "./hterm-terminal.js";
import {
  KEYMAP_SIZE,
  defaultKeymap,
  keyText,
  mediumRawCodes,
  scanCodes,
} from "../devices/keys.js";
import { Fdflags, Rights } from "../../filesystem.js";
import ProcessManager, { TTY } from "../../../process-manager.js";
import * as constants from "../../../constants.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

// Numbers of ioctl requests in Linux
const enum keyboardRequest {
  KIOCSOUND = 0x2f,
  KDMKTONE = 0x30,
  KDGETLED = 0x31,
  KDSETLED = 0x32,
  KDGKBTYPE = 0x33,
  KDSETMODE = 0x3a,
  KDGETMODE = 0x3b,
  KDGKBMODE = 0x44,
  KDSKBMODE = 0x45,
  KDGKBENT = 0x46,
  KDSKBENT = 0x47,
  KDGKBLED = 0x64,
  KDSKBLED = 0x65,
}

const enum vtRequest {
  VT_OPENQRY = 0x00,
  VT_GETMODE = 0x01,
  VT_SETMODE = 0x02,
  VT_GETSTATE = 0x03,
  VT_RELDISP = 0x05,
  VT_ACTIVATE = 0x06,
  VT_WAITACTIVE = 0x07,
  VT_DISALLOCATE = 0x08,
}

const KB_101 = 2;
const enum keyboardMode {
  RAW = 0,
  XLATE = 1,
  MEDIUMRAW = 2,
  UNICODE = 3,
  OFF = 4,
}
const KD_GRAPHICS = 1;
const KEYMAPS = 4;
const VT_MODE_SIZE = 8;

// The only virtual terminal. It gets keys from the page, but it does not draw
// text: programs draw on the framebuffer.
export const CONSOLE_NUMBER = 1;

export class Console extends AbstractTermiosTerminal {
  public keyboardMode: keyboardMode = keyboardMode.UNICODE;
  public displayMode: number = 0;
  public vtMode = new Uint8Array(VT_MODE_SIZE);
  public keymaps = Array.from({ length: KEYMAPS }, (_, i) => defaultKeymap(i));

  constructor(tty: TTY) {
    super({ ...DEFAULT_HTERM_TERMIOS, cc: DEFAULT_HTERM_TERMIOS.cc.slice() });
    this.tty = tty;
  }

  protected override printTerminal(_data: string): void {}

  override getScreenSize(): Winsize {
    return { cellsWidth: 80, cellsHeight: 25, pxWidth: 0, pxHeight: 0 };
  }

  // `event` is undefined if the key is released without an event
  handleKey(
    processManager: ProcessManager,
    key: number | undefined,
    isPressed: boolean,
    event?: KeyboardEvent
  ) {
    switch (this.keyboardMode) {
      case keyboardMode.OFF:
        return;
      case keyboardMode.RAW:
      case keyboardMode.MEDIUMRAW: {
        if (key === undefined) return;
        const codes = this.keyboardMode === keyboardMode.RAW ? scanCodes : mediumRawCodes;
        this.pushBytes(processManager, Uint8Array.from(codes(key, isPressed)));
        return;
      }
      default: {
        if (!isPressed || event === undefined) return;
        const text = keyText({
          key: event.key,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          getModifierState: (modifier) => event.getModifierState(modifier),
        });
        if (text !== "") this.processTerminalInput(processManager, text);
      }
    }
  }
}

export class ConsoleDescriptor extends TerminalDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    private console: Console,
    processManager: ProcessManager
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino, console, processManager);
  }

  override async write(
    buffer: ArrayBuffer
  ): Promise<{ err: number; written: bigint }> {
    return { err: constants.WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }

  override async ioctl(
    request: number,
    buf: Uint8Array,
    workerId?: number,
    type?: number
  ): Promise<number> {
    if (type === KEYBOARD_REQUEST) return this.keyboardIoctl(request, buf);
    if (type === VT_REQUEST) return this.vtIoctl(request, buf);
    return super.ioctl(request, buf, workerId, type);
  }

  private keyboardIoctl(request: number, buf: Uint8Array): number {
    const { console } = this;
    switch (request) {
      case keyboardRequest.KDGKBTYPE:
        buf[0] = KB_101;
        return constants.WASI_ESUCCESS;
      case keyboardRequest.KDGKBMODE:
        buf[0] = console.keyboardMode;
        return constants.WASI_ESUCCESS;
      case keyboardRequest.KDSKBMODE:
        if (buf[0] > keyboardMode.OFF) return constants.WASI_EINVAL;
        console.keyboardMode = buf[0];
        return constants.WASI_ESUCCESS;
      case keyboardRequest.KDGETMODE:
        buf[0] = console.displayMode;
        return constants.WASI_ESUCCESS;
      case keyboardRequest.KDSETMODE:
        if (buf[0] > KD_GRAPHICS) return constants.WASI_EINVAL;
        console.displayMode = buf[0];
        return constants.WASI_ESUCCESS;
      // struct kbentry: map, key, value
      case keyboardRequest.KDGKBENT:
      case keyboardRequest.KDSKBENT: {
        if (buf.byteLength < 4) return constants.WASI_ENOBUFS;
        const [table, key] = buf;
        const map = console.keymaps[table];
        if (map === undefined || key >= KEYMAP_SIZE) return constants.WASI_EINVAL;

        const view = new DataView(buf.buffer, buf.byteOffset + 2, 2);
        if (request === keyboardRequest.KDGKBENT) view.setUint16(0, map[key], true);
        else map[key] = view.getUint16(0, true);
        return constants.WASI_ESUCCESS;
      }
      case keyboardRequest.KDGETLED:
      case keyboardRequest.KDGKBLED:
        buf[0] = 0;
        return constants.WASI_ESUCCESS;
      // A page can not change LEDs, and there is no beeper
      case keyboardRequest.KDSETLED:
      case keyboardRequest.KDSKBLED:
      case keyboardRequest.KDMKTONE:
      case keyboardRequest.KIOCSOUND:
        return constants.WASI_ESUCCESS;
      default:
        return constants.WASI_EINVAL;
    }
  }

  private vtIoctl(request: number, buf: Uint8Array): number {
    const { console } = this;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    switch (request) {
      case vtRequest.VT_OPENQRY:
        if (buf.byteLength < 4) return constants.WASI_ENOBUFS;
        view.setInt32(0, CONSOLE_NUMBER, true);
        return constants.WASI_ESUCCESS;
      case vtRequest.VT_GETMODE:
      case vtRequest.VT_SETMODE:
        if (buf.byteLength < VT_MODE_SIZE) return constants.WASI_ENOBUFS;
        if (request === vtRequest.VT_GETMODE) buf.set(console.vtMode);
        else console.vtMode = buf.slice(0, VT_MODE_SIZE);
        return constants.WASI_ESUCCESS;
      // struct vt_stat: active terminal, signal, terminals in use
      case vtRequest.VT_GETSTATE:
        if (buf.byteLength < 6) return constants.WASI_ENOBUFS;
        view.setUint16(0, CONSOLE_NUMBER, true);
        view.setUint16(2, 0, true);
        view.setUint16(4, 1 | (1 << CONSOLE_NUMBER), true);
        return constants.WASI_ESUCCESS;
      case vtRequest.VT_ACTIVATE:
      case vtRequest.VT_WAITACTIVE:
        return buf[0] === CONSOLE_NUMBER
          ? constants.WASI_ESUCCESS
          : constants.WASI_ENXIO;
      case vtRequest.VT_RELDISP:
      case vtRequest.VT_DISALLOCATE:
        return constants.WASI_ESUCCESS;
      default:
        return constants.WASI_EINVAL;
    }
  }
}
