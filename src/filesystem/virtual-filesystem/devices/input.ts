import { AbstractVirtualDeviceDescriptor } from "./abstract-device-descriptor.js";
import { major } from "./driver-manager.js";
import { DeviceFilesystem } from "./device-filesystem.js";
import { FramebufferDeviceDriver } from "./framebuffer.js";
import { KEY_CODES } from "./keys.js";
import { Console, ConsoleDescriptor, CONSOLE_NUMBER } from "../terminals/console.js";
import { Terminal, TerminalDriver } from "../terminals/terminal.js";
import { Descriptor, Fdflags, Rights } from "../../filesystem.js";
import { EventType, PollEvent, UserData } from "../../../types.js";
import ProcessManager from "../../../process-manager.js";
import { now } from "../../../utils.js";
import * as constants from "../../../constants.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

// Minor numbers. The first ones are consoles, 0 is the active one
const enum minor {
  CONSOLE = 0,
  MICE = 63,
  KEYBOARD = 64,
  MOUSE = 65,
}

const enum type {
  EV_SYN = 0,
  EV_KEY = 1,
  EV_REL = 2,
  EV_REP = 0x14,
}
const enum rel {
  X = 0,
  Y = 1,
  HWHEEL = 6,
  WHEEL = 8,
}
const SYN_REPORT = 0;
const SYN_DROPPED = 3;
const KEY_CNT = 0x300;
const KEY_LEFTMETA = 125;
const KEY_RIGHTMETA = 126;
// The other buttons have the next numbers, in the order of `MouseEvent.buttons`
const BTN_LEFT = 0x110;
const BUTTONS = 5;

// Values of events for keys
const enum keyState {
  RELEASED = 0,
  PRESSED = 1,
  REPEATED = 2,
}

// Numbers of ioctl requests for /dev/input/event*, without their type
const EVENT_REQUEST = 0x45;
const enum request {
  EVIOCGVERSION = 0x01,
  EVIOCGID = 0x02,
  EVIOCGREP = 0x03,
  EVIOCGNAME = 0x06,
  EVIOCGPHYS = 0x07,
  EVIOCGUNIQ = 0x08,
  EVIOCGPROP = 0x09,
  EVIOCGKEY = 0x18,
  EVIOCGLED = 0x19,
  EVIOCGSND = 0x1a,
  EVIOCGSW = 0x1b,
  EVIOCGBIT = 0x20, // + type of events
  EVIOCGBIT_END = 0x3f,
  EVIOCGRAB = 0x90,
  EVIOCSCLOCKID = 0xa0,
}
const EV_VERSION = 0x010001;
const BUS_VIRTUAL = 6;

// struct input_event: seconds and microseconds of 64 bits, type, code, value
const EVENT_SIZE = 24;
const MAX_EVENTS = 1024;

const WHEEL_STEP = 100; // pixels
const LINE_HEIGHT = 40;

type InputEvent = { type: number; code: number; value: number };

// A read waits until the device has data for the descriptor
abstract class InputDescriptor extends AbstractVirtualDeviceDescriptor {
  private references: number = 1;
  // A process has one read and one poll of a descriptor at a time
  private readers = new Map<number, (err: number) => void>();
  private polls = new Map<string, () => void>();

  // Undefined if there is no data
  protected abstract take(len: number): ArrayBuffer | undefined;
  protected abstract get available(): number;
  protected abstract release(): void;

  isatty(): boolean {
    return false;
  }

  protected notify() {
    const waiting = [...this.readers.values(), ...this.polls.values()];
    this.readers.clear();
    this.polls.clear();
    waiting.forEach((resolve) => resolve(constants.WASI_ESUCCESS));
  }

  override async read(
    len: number,
    workerId: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    for (;;) {
      const buffer = this.take(len);
      if (buffer !== undefined) return { err: constants.WASI_ESUCCESS, buffer };

      const err =
        (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) !== 0
          ? constants.WASI_EAGAIN
          : await new Promise<number>((resolve) => this.readers.set(workerId, resolve));
      if (err !== constants.WASI_ESUCCESS) return { err, buffer: new ArrayBuffer(0) };
    }
  }

  override interrupt(workerId: number): void {
    const resolve = this.readers.get(workerId);
    this.readers.delete(workerId);
    resolve?.(constants.WASI_EINTR);
  }

  override async addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    if (eventType === constants.WASI_EVENTTYPE_FD_READ && this.available === 0)
      await new Promise<void>((resolve) =>
        this.polls.set(`${workerId}/${userdata}`, resolve)
      );
    return {
      userdata,
      error: constants.WASI_ESUCCESS,
      eventType,
      nbytes: BigInt(this.available),
    };
  }

  override duplicateFd() {
    this.references++;
  }

  override async close(): Promise<number> {
    if (--this.references === 0) this.release();
    return constants.WASI_ESUCCESS;
  }
}

// /dev/input/event*
class EventDevice {
  public descriptors = new Set<EventDescriptor>();
  // The only descriptor that gets events, if a program asked for that
  public grabbedBy: EventDescriptor | undefined = undefined;
  public pressed = new Set<number>();

  constructor(
    public readonly name: string,
    public readonly product: number,
    // Codes for each type of events
    public readonly codes: Record<number, number[]>
  ) {}

  send(events: InputEvent[]) {
    if (events.length === 0) return;
    for (const { type: eventType, code, value } of events)
      if (eventType === type.EV_KEY) {
        if (value === keyState.RELEASED) this.pressed.delete(code);
        else this.pressed.add(code);
      }

    const report = [...events, { type: type.EV_SYN, code: SYN_REPORT, value: 0 }];
    const receivers = this.grabbedBy ? [this.grabbedBy] : this.descriptors;
    for (const descriptor of receivers) descriptor.push(report);
  }
}

class EventDescriptor extends InputDescriptor {
  private events: ArrayBuffer[] = [];

  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    private device: EventDevice
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino);
    device.descriptors.add(this);
  }

  push(events: InputEvent[]) {
    if (this.events.length + events.length > MAX_EVENTS) {
      this.events = [];
      events = [{ type: type.EV_SYN, code: SYN_DROPPED, value: 0 }, ...events.slice(-1)];
    }

    const time = now(constants.WASI_CLOCK_REALTIME, 0n) / 1000n;
    for (const event of events) {
      const view = new DataView(new ArrayBuffer(EVENT_SIZE));
      view.setBigInt64(0, time / 1000000n, true);
      view.setBigInt64(8, time % 1000000n, true);
      view.setUint16(16, event.type, true);
      view.setUint16(18, event.code, true);
      view.setInt32(20, event.value, true);
      this.events.push(view.buffer as ArrayBuffer);
    }
    this.notify();
  }

  protected override get available(): number {
    return this.events.length * EVENT_SIZE;
  }

  protected override take(len: number): ArrayBuffer | undefined {
    if (this.events.length === 0) return undefined;
    const events = this.events.splice(0, Math.floor(len / EVENT_SIZE));
    const result = new Uint8Array(events.length * EVENT_SIZE);
    events.forEach((event, i) => result.set(new Uint8Array(event), i * EVENT_SIZE));
    return result.buffer;
  }

  override async read(
    len: number,
    workerId: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    // Events are never divided
    if (len < EVENT_SIZE)
      return { err: constants.WASI_EINVAL, buffer: new ArrayBuffer(0) };
    return super.read(len, workerId);
  }

  protected override release() {
    this.device.descriptors.delete(this);
    if (this.device.grabbedBy === this) this.device.grabbedBy = undefined;
  }

  override async ioctl(
    command: number,
    argBuffer: Uint8Array,
    _workerId?: number,
    requestType?: number
  ): Promise<number> {
    if (requestType !== EVENT_REQUEST) return constants.WASI_ENOTTY;

    const { device } = this;
    // The program gives the size of the buffer
    const set = (data: Uint8Array) => {
      argBuffer.fill(0);
      argBuffer.set(data.subarray(0, argBuffer.byteLength));
      return constants.WASI_ESUCCESS;
    };
    const setBits = (codes: Iterable<number>) => {
      const bits = new Uint8Array(KEY_CNT / 8);
      for (const code of codes) bits[code >> 3] |= 1 << (code & 7);
      return set(bits);
    };
    const setNumbers = (numbers: Uint16Array | Uint32Array) =>
      set(new Uint8Array(numbers.buffer));

    if (request.EVIOCGBIT <= command && command <= request.EVIOCGBIT_END) {
      const eventType = command - request.EVIOCGBIT;
      return setBits(
        eventType === type.EV_SYN
          ? [type.EV_SYN, ...Object.keys(device.codes).map(Number)]
          : device.codes[eventType] ?? []
      );
    }

    switch (command) {
      case request.EVIOCGVERSION:
        return setNumbers(Uint32Array.of(EV_VERSION));
      case request.EVIOCGID:
        return setNumbers(Uint16Array.of(BUS_VIRTUAL, 1, device.product, 1));
      // Delay and period of repeated keys. The system decides, so these are
      // only the usual values.
      case request.EVIOCGREP:
        return device.codes[type.EV_REP] === undefined
          ? constants.WASI_ENOSYS
          : setNumbers(Uint32Array.of(500, 33));
      case request.EVIOCGNAME:
        return set(new TextEncoder().encode(`${device.name}\0`));
      case request.EVIOCGPHYS:
      case request.EVIOCGUNIQ:
        return constants.WASI_ENOENT;
      case request.EVIOCGPROP:
      case request.EVIOCGLED:
      case request.EVIOCGSND:
      case request.EVIOCGSW:
        return set(new Uint8Array(0));
      case request.EVIOCGKEY:
        return setBits(device.pressed);
      case request.EVIOCGRAB: {
        const isGrabbed = argBuffer.some((byte) => byte !== 0);
        if (isGrabbed ? device.grabbedBy !== undefined : device.grabbedBy !== this)
          return isGrabbed ? constants.WASI_EBUSY : constants.WASI_EINVAL;
        device.grabbedBy = isGrabbed ? this : undefined;
        return constants.WASI_ESUCCESS;
      }
      // The monotonic clock of a process starts together with the process
      case request.EVIOCSCLOCKID:
        return argBuffer[0] === constants.WASI_CLOCK_REALTIME
          ? constants.WASI_ESUCCESS
          : constants.WASI_EINVAL;
      default:
        return constants.WASI_EINVAL;
    }
  }
}

// Commands of PS/2 mice
const enum ps2 {
  GET_STATUS = 0xe9,
  GET_ID = 0xf2,
  SET_RATE = 0xf3,
  RESET = 0xff,
  ACK = 0xfa,
  SELF_TEST_PASSED = 0xaa,
}
// Mice get a wheel, and then two more buttons, after these rates
const WHEEL_RATES = "200,100,80";
const BUTTONS_RATES = "200,200,80";
const enum mouseId {
  PS2 = 0,
  WHEEL = 3,
  BUTTONS = 4,
}

type Movement = { dx: number; dy: number; wheel: number; buttons: number };

// /dev/input/mice, a mouse with the PS/2 protocol
class MiceDescriptor extends InputDescriptor {
  private id: mouseId = mouseId.PS2;
  private rates: number[] = [];
  private isRateNext: boolean = false;

  private answer: number[] = [];
  private movements: Movement[] = [];

  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    private descriptors: Set<MiceDescriptor>
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino);
    descriptors.add(this);
  }

  push(movement: Movement) {
    const last = this.movements[this.movements.length - 1];
    if (last?.buttons === movement.buttons) {
      last.dx += movement.dx;
      last.dy += movement.dy;
      last.wheel += movement.wheel;
    } else this.movements.push({ ...movement });
    this.notify();
  }

  protected override get available(): number {
    if (this.answer.length > 0) return this.answer.length;
    return this.movements.length === 0 ? 0 : this.id === mouseId.PS2 ? 3 : 4;
  }

  private packet(): number[] {
    const limit = (value: number, max: number) => Math.min(Math.max(value, -max), max);
    const movement = this.movements[0];
    const dx = limit(movement.dx, 127);
    const dy = limit(movement.dy, 127);
    const wheel = this.id === mouseId.PS2 ? 0 : limit(movement.wheel, 7);
    movement.dx -= dx;
    movement.dy -= dy;
    movement.wheel = this.id === mouseId.PS2 ? 0 : movement.wheel - wheel;
    const { buttons } = movement;
    if (movement.dx === 0 && movement.dy === 0 && movement.wheel === 0)
      this.movements.shift();

    // Up is positive in this protocol
    const packet = [
      8 | (buttons & 7) | (dx < 0 ? 0x10 : 0) | (dy > 0 ? 0x20 : 0),
      dx & 0xff,
      -dy & 0xff,
    ];
    if (this.id === mouseId.WHEEL) packet.push(-wheel & 0xff);
    if (this.id === mouseId.BUTTONS)
      packet.push((-wheel & 0x0f) | ((buttons & 0x18) << 1));
    return packet;
  }

  protected override take(len: number): ArrayBuffer | undefined {
    if (len === 0) return new ArrayBuffer(0);
    if (this.answer.length === 0) {
      if (this.movements.length === 0) return undefined;
      this.answer = this.packet();
    }
    return Uint8Array.from(this.answer.splice(0, len)).buffer;
  }

  protected override release() {
    this.descriptors.delete(this);
  }

  override async write(
    buffer: ArrayBuffer
  ): Promise<{ err: number; written: bigint }> {
    for (const byte of new Uint8Array(buffer)) {
      // Like in Linux, an answer that was not read is lost
      this.answer = [ps2.ACK];
      if (this.isRateNext) {
        this.isRateNext = false;
        this.rates = [...this.rates, byte].slice(-3);
        const rates = this.rates.join();
        if (rates === WHEEL_RATES) this.id = mouseId.WHEEL;
        else if (rates === BUTTONS_RATES) this.id = mouseId.BUTTONS;
        continue;
      }
      switch (byte) {
        case ps2.SET_RATE:
          this.isRateNext = true;
          break;
        case ps2.GET_ID:
          this.answer.push(this.id);
          break;
        // Enabled, usual resolution and rate
        case ps2.GET_STATUS:
          this.answer.push(0x60, 3, 100);
          break;
        case ps2.RESET:
          this.id = mouseId.PS2;
          this.answer.push(ps2.SELF_TEST_PASSED, this.id);
          break;
      }
    }
    this.notify();
    return { err: constants.WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }
}

// Ctrl-V has another meaning in terminals
const isPasteShortcut = ({ code, ctrlKey, shiftKey, metaKey }: KeyboardEvent) =>
  code === "KeyV" && ((ctrlKey && shiftKey) || metaKey);

// Keyboard and mouse from the events of an element of the page
export class InputDeviceDriver implements TerminalDriver {
  terminals: Record<number, Terminal> = {};
  private processManager: ProcessManager;
  private devfs: DeviceFilesystem;
  private framebufferDriver: FramebufferDeviceDriver;

  private element: HTMLElement | undefined = undefined;
  private listeners: AbortController;
  private nodes: Record<string, number>;

  private console: Console;
  private keyboard: EventDevice;
  private mouse: EventDevice;
  private mice = new Set<MiceDescriptor>();

  // Undefined if programs start with the pointer in the middle of the screen
  private position: { x: number; y: number } | undefined;
  private buttons: number;
  private wheel: { x: number; y: number };

  async initDriver(args: Object): Promise<number> {
    const { processManager, devfs, framebufferDriver } = args as {
      processManager: ProcessManager;
      devfs: DeviceFilesystem;
      framebufferDriver: FramebufferDeviceDriver;
    };
    this.processManager = processManager;
    this.devfs = devfs;
    this.framebufferDriver = framebufferDriver;
    return constants.WASI_ESUCCESS;
  }

  async initDevice({ element }: { element: HTMLElement }): Promise<number> {
    if (this.element !== undefined) return constants.WASI_EBUSY;
    this.element = element;

    this.console = new Console(
      { maj: major.MAJ_INPUT, min: CONSOLE_NUMBER },
      this.processManager,
      () => this.framebufferDriver.framebuffer
    );
    this.framebufferDriver.onRefresh = () => this.console.refresh();
    this.terminals = { [minor.CONSOLE]: this.console, [CONSOLE_NUMBER]: this.console };
    this.keyboard = new EventDevice("jswasi keyboard", 1, {
      [type.EV_KEY]: Object.values(KEY_CODES),
      [type.EV_REP]: [0, 1],
    });
    this.mouse = new EventDevice("jswasi mouse", 2, {
      [type.EV_KEY]: Array.from({ length: BUTTONS }, (_, i) => BTN_LEFT + i),
      [type.EV_REL]: [rel.X, rel.Y, rel.HWHEEL, rel.WHEEL],
    });
    this.position = undefined;
    this.buttons = 0;
    this.wheel = { x: 0, y: 0 };
    this.listen(element);

    this.nodes = {
      tty0: minor.CONSOLE,
      [`tty${CONSOLE_NUMBER}`]: CONSOLE_NUMBER,
      "input/mice": minor.MICE,
      "input/event0": minor.KEYBOARD,
      "input/event1": minor.MOUSE,
    };
    let err = await this.devfs.mkdirat(undefined, "input");
    for (const [path, min] of Object.entries(this.nodes))
      err ||= await this.devfs.mknodat(undefined, path, vfs.mkDev(major.MAJ_INPUT, min));
    return err;
  }

  async teardownDevice(_min: number): Promise<number> {
    if (this.element === undefined) return constants.WASI_ENODEV;
    this.listeners.abort();
    this.element = undefined;
    this.terminals = {};
    this.framebufferDriver.onRefresh = () => {};
    let err = constants.WASI_ESUCCESS;
    for (const path of Object.keys(this.nodes))
      err ||= await this.devfs.unlinkat(undefined, path, false);
    return err || this.devfs.unlinkat(undefined, "input", true);
  }

  async teardownDriver(): Promise<number> {
    return constants.WASI_ESUCCESS;
  }

  async getDesc(
    min: number,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev
  ): Promise<{ desc?: Descriptor; err: number }> {
    if (this.element === undefined) return { err: constants.WASI_ENODEV };

    const args = [fs_flags, fs_rights_base, fs_rights_inheriting, ino] as const;
    // The pointer of a new program is in the middle of the screen
    if (
      (min === minor.MICE || min === minor.MOUSE) &&
      this.mice.size + this.mouse.descriptors.size === 0
    )
      this.position = undefined;

    let desc: Descriptor;
    if (min === minor.MICE) desc = new MiceDescriptor(...args, this.mice);
    else if (min === minor.KEYBOARD) desc = new EventDescriptor(...args, this.keyboard);
    else if (min === minor.MOUSE) desc = new EventDescriptor(...args, this.mouse);
    else desc = new ConsoleDescriptor(...args, this.console, this.processManager);
    return { err: constants.WASI_ESUCCESS, desc };
  }

  private listen(element: HTMLElement) {
    // Only elements with this attribute can have the focus
    if (element.tabIndex < 0) element.tabIndex = 0;
    // Touches move the pointer, they do not scroll the page
    element.style.touchAction = "none";

    this.listeners = new AbortController();
    const listen = <K extends keyof HTMLElementEventMap>(
      name: K,
      listener: (event: HTMLElementEventMap[K]) => void
    ) =>
      element.addEventListener(name, listener, {
        signal: this.listeners.signal,
        passive: false,
      });

    listen("keydown", (event) => this.handleKey(event, true));
    listen("keyup", (event) => this.handleKey(event, false));
    listen("paste", (event) => {
      event.preventDefault();
      this.console.paste(event.clipboardData?.getData("text/plain") ?? "");
    });
    listen("blur", () => this.releaseKeys());

    listen("pointerdown", (event) => {
      element.focus({ preventScroll: true });
      // Get movements until the button is released, also outside of the element
      if (document.pointerLockElement !== element)
        element.setPointerCapture(event.pointerId);
      this.handlePointer(event);
    });
    listen("pointermove", (event) => this.handlePointer(event));
    listen("pointerup", (event) => this.handlePointer(event));
    listen("pointercancel", (event) => this.handlePointer(event));
    listen("wheel", (event) => this.handleWheel(event));
    // No menu, no scrolling with the middle button
    listen("contextmenu", (event) => event.preventDefault());
    listen("mousedown", (event) => event.preventDefault());
  }

  private handleKey(event: KeyboardEvent, isPressed: boolean) {
    // The browser makes a paste event from these keys
    if (event.isComposing || isPasteShortcut(event)) return;
    event.preventDefault();

    const key = KEY_CODES[event.code];
    const { pressed } = this.keyboard;
    if (key !== undefined) {
      // The key was pressed when another element had the focus
      if (!isPressed && !pressed.has(key)) return;
      const value = !isPressed
        ? keyState.RELEASED
        : pressed.has(key)
        ? keyState.REPEATED
        : keyState.PRESSED;
      this.keyboard.send([{ type: type.EV_KEY, code: key, value }]);
    }
    if (this.keyboard.grabbedBy === undefined)
      this.console.handleKey(key, isPressed, event);

    // macOS does not tell when other keys are released together with this one
    if (!isPressed && (key === KEY_LEFTMETA || key === KEY_RIGHTMETA))
      this.releaseKeys();
  }

  private releaseKeys() {
    for (const key of [...this.keyboard.pressed]) {
      this.keyboard.send([{ type: type.EV_KEY, code: key, value: keyState.RELEASED }]);
      if (this.keyboard.grabbedBy === undefined)
        this.console.handleKey(key, false);
    }
  }

  // Position of the pointer in pixels of the screen
  private getPosition(x: number, y: number): { x: number; y: number } {
    const { element } = this;
    const { framebuffer } = this.framebufferDriver;
    if (framebuffer?.canvas === element) return framebuffer.pixelAt(x, y);

    const limit = (value: number) => Math.min(Math.max(value, 0), 1);
    return {
      x: Math.round(limit(x) * element.clientWidth),
      y: Math.round(limit(y) * element.clientHeight),
    };
  }

  private handlePointer(event: PointerEvent) {
    const { element } = this;
    let dx: number, dy: number;
    if (document.pointerLockElement === element) {
      dx = Math.round(event.movementX);
      dy = Math.round(event.movementY);
    } else {
      // Mice send movements, but this way the pointer of a program stays at the
      // position of the pointer in the page
      const { left, top } = element.getBoundingClientRect();
      const position = this.getPosition(
        (event.clientX - left - element.clientLeft) / element.clientWidth,
        (event.clientY - top - element.clientTop) / element.clientHeight
      );
      this.position ??= this.getPosition(0.5, 0.5);
      // Programs move the pointer if it is outside of a smaller mode
      const last = this.getPosition(1, 1);
      this.position.x = Math.min(this.position.x, last.x);
      this.position.y = Math.min(this.position.y, last.y);
      dx = position.x - this.position.x;
      dy = position.y - this.position.y;
      this.position = position;
    }
    this.sendMouse({ dx, dy, buttons: event.buttons & ((1 << BUTTONS) - 1) });
  }

  private handleWheel(event: WheelEvent) {
    event.preventDefault();
    const scale =
      event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
        ? 1
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? LINE_HEIGHT
        : WHEEL_STEP;
    this.wheel.x += event.deltaX * scale;
    this.wheel.y += event.deltaY * scale;
    const steps = (delta: number) => Math.trunc(delta / WHEEL_STEP);
    const hwheel = steps(this.wheel.x);
    const wheel = -steps(this.wheel.y) || 0;
    this.wheel.x %= WHEEL_STEP;
    this.wheel.y %= WHEEL_STEP;
    this.sendMouse({ wheel, hwheel });
  }

  private sendMouse({ dx = 0, dy = 0, wheel = 0, hwheel = 0, buttons = this.buttons }) {
    const changed = buttons ^ this.buttons;
    this.buttons = buttons;

    const events: InputEvent[] = [];
    const add = (eventType: number, code: number, value: number) =>
      events.push({ type: eventType, code, value });
    if (dx !== 0) add(type.EV_REL, rel.X, dx);
    if (dy !== 0) add(type.EV_REL, rel.Y, dy);
    if (wheel !== 0) add(type.EV_REL, rel.WHEEL, wheel);
    if (hwheel !== 0) add(type.EV_REL, rel.HWHEEL, hwheel);
    for (let i = 0; i < BUTTONS; i++)
      if (changed & (1 << i)) add(type.EV_KEY, BTN_LEFT + i, (buttons >> i) & 1);
    if (events.length === 0) return;

    this.mouse.send(events);
    if (this.mouse.grabbedBy === undefined)
      for (const descriptor of this.mice) descriptor.push({ dx, dy, wheel, buttons });
  }
}
