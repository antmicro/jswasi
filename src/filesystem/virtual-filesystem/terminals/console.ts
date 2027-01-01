import { AbstractTermiosTerminal, Winsize } from "./terminal.js";
import {
  KEYBOARD_REQUEST,
  TerminalDescriptor,
  VT_REQUEST,
} from "./terminal-descriptor.js";
import { DEFAULT_HTERM_TERMIOS } from "./hterm-terminal.js";
import { Screen } from "./screen.js";
import { TextRenderer } from "./text-renderer.js";
import { Framebuffer } from "../devices/framebuffer.js";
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
const VT_PROCESS = 1;

// The size without a framebuffer
const DEFAULT_SIZE = { columns: 80, rows: 25 };

// The only virtual terminal. It gets keys from the page and shows text on the
// framebuffer, if there is one.
export const CONSOLE_NUMBER = 1;

export class Console extends AbstractTermiosTerminal {
  public keyboardMode: keyboardMode = keyboardMode.UNICODE;
  public vtMode: Uint8Array = new Uint8Array(VT_MODE_SIZE);
  // The process that controls the terminal, for instance an X server, and a
  // function that restores the modes if it ends without doing it
  private owner: { pid: number; restore: () => void } | undefined = undefined;
  public keymaps = Array.from({ length: KEYMAPS }, (_, i) => defaultKeymap(i));

  private displayMode: number = 0;
  private screen: Screen;
  private renderer: TextRenderer | undefined = undefined;
  // Programs can use the framebuffer without the console, so it is empty until
  // there is some text
  private hasText: boolean = false;
  private drawnMode: object | undefined = undefined;
  private decoder = new TextDecoder();

  constructor(
    tty: TTY,
    private processManager: ProcessManager,
    private getFramebuffer: () => Framebuffer | undefined
  ) {
    super({ ...DEFAULT_HTERM_TERMIOS, cc: DEFAULT_HTERM_TERMIOS.cc.slice() });
    this.tty = tty;
    const { columns, rows } = DEFAULT_SIZE;
    this.screen = new Screen(columns, rows, (text) =>
      this.processTerminalInput(this.processManager, text)
    );
  }

  protected override printTerminal(data: string): void {
    this.updateSize();
    this.hasText = true;
    this.screen.write(data);
  }

  // Characters can be divided between writes
  write(data: ArrayBuffer) {
    this.sendTerminalOutput(this.decoder.decode(data, { stream: true }));
  }

  // The size depends on the mode of the framebuffer
  private updateSize() {
    const { screen } = this;
    const mode = this.getFramebuffer()?.mode;
    const { columns, rows } = mode ? TextRenderer.screenSize(mode) : DEFAULT_SIZE;
    if (columns === screen.columns && rows === screen.rows) return;

    screen.resize(columns, rows);
    for (const pid of this.processManager.foregroundProcesses(this))
      this.processManager.publishEvent(constants.WASI_EXT_EVENT_WINCH, pid);
  }

  override getScreenSize(): Winsize {
    this.updateSize();
    const mode = this.getFramebuffer()?.mode;
    return {
      cellsWidth: this.screen.columns,
      cellsHeight: this.screen.rows,
      pxWidth: mode?.width ?? 0,
      pxHeight: mode?.height ?? 0,
    };
  }

  // Has to be called for each refresh of the screen
  refresh() {
    if (this.owner && this.processManager.processInfos[this.owner.pid] === undefined)
      this.owner.restore();

    const framebuffer = this.getFramebuffer();
    if (framebuffer === undefined || !this.hasText || this.displayMode === KD_GRAPHICS)
      return;

    this.updateSize();
    this.renderer ??= new TextRenderer();
    // The picture is empty after a change of the mode
    if (framebuffer.mode !== this.drawnMode) this.renderer.invalidate();
    this.drawnMode = framebuffer.mode;
    this.renderer.draw(this.screen, framebuffer);
  }

  get isGraphical(): boolean {
    return this.displayMode === KD_GRAPHICS;
  }

  setVtMode(mode: Uint8Array, pid: number) {
    this.vtMode = mode;
    if (mode[0] !== VT_PROCESS) {
      this.owner = undefined;
      return;
    }
    const { keyboardMode, displayMode, keymaps } = this;
    const termios = { ...this.termios, cc: this.termios.cc.slice() };
    const savedKeymaps = keymaps.map((map) => map.slice());
    const framebuffer = this.getFramebuffer();
    const framebufferMode = framebuffer?.mode;
    const restore = () => {
      this.owner = undefined;
      this.vtMode = new Uint8Array(VT_MODE_SIZE);
      this.termios = termios;
      this.keymaps = savedKeymaps;
      this.setKeyboardMode(keyboardMode);
      framebuffer?.restoreMode(framebufferMode);
      this.setDisplayMode(displayMode);
    };
    this.owner = { pid: this.processManager.processInfos[pid]?.tgid ?? pid, restore };
  }

  setKeyboardMode(mode: keyboardMode) {
    const isText = (value: keyboardMode) =>
      value === keyboardMode.XLATE || value === keyboardMode.UNICODE;
    if (isText(mode) && !isText(this.keyboardMode)) {
      // The next program can not use the remaining codes of keys
      this.readToUser(this.dataForUser());
      // Programs that read raw keys often leave their picture
      this.renderer?.invalidate();
    }
    this.keyboardMode = mode;
  }

  // Programs that draw on the framebuffer turn text off
  setDisplayMode(mode: number) {
    if (mode !== KD_GRAPHICS) this.renderer?.invalidate();
    this.displayMode = mode;
  }

  paste(text: string) {
    if (
      this.keyboardMode !== keyboardMode.XLATE &&
      this.keyboardMode !== keyboardMode.UNICODE
    )
      return;
    // Enter sends CR, and a pasted text can not end the paste mode on its own
    text = text.replace(/\r?\n/g, "\r").replaceAll("\x1b", "");
    if (this.screen.hasBracketedPaste) text = `\x1b[200~${text}\x1b[201~`;
    this.processTerminalInput(this.processManager, text);
  }

  // `event` is undefined if the key is released without an event
  handleKey(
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
        this.pushBytes(this.processManager, Uint8Array.from(codes(key, isPressed)));
        return;
      }
      default: {
        if (!isPressed || event === undefined) return;
        const text = keyText({
          key: event.key,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          isAltGr: event.getModifierState("AltGraph"),
          hasApplicationKeys: this.screen.hasApplicationKeys,
        });
        if (text !== "") this.processTerminalInput(this.processManager, text);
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
    this.console.write(buffer);
    return { err: constants.WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }

  override async ioctl(
    request: number,
    buf: Uint8Array,
    workerId?: number,
    type?: number
  ): Promise<number> {
    if (type === KEYBOARD_REQUEST) return this.keyboardIoctl(request, buf);
    if (type === VT_REQUEST) return this.vtIoctl(request, buf, workerId);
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
        console.setKeyboardMode(buf[0]);
        return constants.WASI_ESUCCESS;
      case keyboardRequest.KDGETMODE:
        buf[0] = console.isGraphical ? KD_GRAPHICS : 0;
        return constants.WASI_ESUCCESS;
      case keyboardRequest.KDSETMODE:
        if (buf[0] > KD_GRAPHICS) return constants.WASI_EINVAL;
        console.setDisplayMode(buf[0]);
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

  private vtIoctl(request: number, buf: Uint8Array, workerId: number): number {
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
        else console.setVtMode(buf.slice(0, VT_MODE_SIZE), workerId);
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
