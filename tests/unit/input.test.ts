import { describe, test, expect, beforeEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import {
  DriverManager,
  major,
} from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { FramebufferDeviceDriver } from "../../src/filesystem/virtual-filesystem/devices/framebuffer";
import { InputDeviceDriver } from "../../src/filesystem/virtual-filesystem/devices/input";
import {
  keyText,
  mediumRawCodes,
  scanCodes,
} from "../../src/filesystem/virtual-filesystem/devices/keys";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";

const KDSKBMODE = 0x45;
const KDGKBMODE = 0x44;
const KDSETMODE = 0x3a;
const KDGETMODE = 0x3b;
const KEYBOARD_REQUEST = 0x4b;
const VT_SETMODE = 0x02;
const VT_REQUEST = 0x56;
const EVENT_REQUEST = 0x45;
const EVIOCGRAB = 0x90;

let driver: InputDeviceDriver;
let tfs: TopLevelFs;
let listeners: Record<string, (event: any) => void>;
let element: any;
let processes: Record<number, { tgid: number }>;
let framebufferDriver: FramebufferDeviceDriver;

const open = async (path: string): Promise<Descriptor> => {
  const { err, desc } = await tfs.open(path);
  expect(err).toBe(constants.WASI_ESUCCESS);
  await desc.setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
  return desc;
};

const key = (name: string, code: string, text: string) =>
  listeners[name]({
    code,
    key: text,
    ctrlKey: false,
    altKey: false,
    preventDefault: () => {},
    getModifierState: () => false,
  });
const pointer = (clientX: number, clientY: number, buttons: number = 0) =>
  listeners["pointermove"]({ clientX, clientY, buttons });

// Type, code and value of events
const events = async (desc: Descriptor) => {
  const { buffer } = await desc.read(4096, 0);
  const view = new DataView(buffer);
  return Array.from({ length: buffer.byteLength / 24 }, (_, i) => [
    view.getUint16(i * 24 + 16, true),
    view.getUint16(i * 24 + 18, true),
    view.getInt32(i * 24 + 20, true),
  ]);
};
const bytes = async (desc: Descriptor) => [
  ...new Uint8Array((await desc.read(64, 0)).buffer),
];

beforeEach(async () => {
  listeners = {};
  (globalThis as any).document = {};
  element = {
    tabIndex: -1,
    style: {},
    clientWidth: 100,
    clientHeight: 100,
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    addEventListener: (name: string, listener: any) => (listeners[name] = listener),
  };

  const manager = new DriverManager();
  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  await tfs.createDir("/dev");
  processes = { 5: { tgid: 5 } };
  const processManager = {
    processInfos: processes,
    stopBackgroundReader: () => false,
    foregroundProcesses: () => [],
  };
  await tfs.addMountFs(
    "/dev",
    await createDeviceFilesystem(manager, processManager as any)
  );
  driver = manager.getDriver(major.MAJ_INPUT) as InputDeviceDriver;
  framebufferDriver = manager.getDriver(major.MAJ_FRAMEBUFFER) as FramebufferDeviceDriver;
});

describe("Test input devices", () => {
  test("Devices should exist only with an element", async () => {
    expect((await tfs.open("/dev/input/event0")).err).toBe(constants.WASI_ENOENT);
    expect((await tfs.open("/dev/tty0")).err).toBe(constants.WASI_ENOENT);
    expect(await driver.initDevice({ element })).toBe(constants.WASI_ESUCCESS);
    expect(await driver.initDevice({ element })).toBe(constants.WASI_EBUSY);
    expect(element.tabIndex).toBe(0);
    await open("/dev/input/event0");
    expect(await driver.teardownDevice(0)).toBe(constants.WASI_ESUCCESS);
    expect((await tfs.open("/dev/input/event0")).err).toBe(constants.WASI_ENOENT);
  });

  describe("With an element", () => {
    beforeEach(async () => {
      await driver.initDevice({ element });
    });

    test("Console should be restored when its owner was killed", async () => {
      const console = await open("/dev/tty0");
      const set = async (request: number, value: number, type: number) =>
        expect(await console.ioctl(request, Uint8Array.of(value, 0, 0, 0, 0, 0, 0, 0), 5, type)).toBe(0);
      const modes = async () => {
        const result = [new Uint8Array(4), new Uint8Array(4)];
        await console.ioctl(KDGETMODE, result[0], 5, KEYBOARD_REQUEST);
        await console.ioctl(KDGKBMODE, result[1], 5, KEYBOARD_REQUEST);
        return result.map(([mode]) => mode);
      };
      const before = await modes();
      await set(VT_SETMODE, 1, VT_REQUEST);
      await set(KDSETMODE, 1, KEYBOARD_REQUEST);
      await set(KDSKBMODE, 2, KEYBOARD_REQUEST);
      framebufferDriver.onRefresh();
      expect(await modes()).toEqual([1, 2]);
      delete processes[5];
      framebufferDriver.onRefresh();
      expect(await modes()).toEqual(before);
    });

    test("Keyboard should send events", async () => {
      const keyboard = await open("/dev/input/event0");
      expect((await keyboard.read(24, 0)).err).toBe(constants.WASI_EAGAIN);
      expect((await keyboard.read(23, 0)).err).toBe(constants.WASI_EINVAL);
      key("keydown", "KeyA", "a");
      key("keydown", "KeyA", "a");
      listeners["blur"]({});
      key("keyup", "KeyA", "a");
      const sync = [0, 0, 0];
      expect(await events(keyboard)).toEqual([
        [1, 30, 1], sync, [1, 30, 2], sync, [1, 30, 0], sync,
      ]);
    });

    test("A signal should interrupt a read", async () => {
      const { desc } = await tfs.open("/dev/input/event0");
      const read = desc.read(24, 5);
      desc.interrupt(5);
      expect((await read).err).toBe(constants.WASI_EINTR);
    });

    test("Grabbed keyboard should belong to one descriptor", async () => {
      const first = await open("/dev/input/event0");
      const second = await open("/dev/input/event0");
      const grab = (desc: Descriptor, value: number) =>
        desc.ioctl(EVIOCGRAB, Uint8Array.of(value, 0, 0, 0), 0, EVENT_REQUEST);
      expect(await grab(first, 1)).toBe(constants.WASI_ESUCCESS);
      expect(await grab(second, 1)).toBe(constants.WASI_EBUSY);
      key("keydown", "KeyA", "a");
      expect((await second.read(24, 0)).err).toBe(constants.WASI_EAGAIN);
      expect((await events(first)).length).toBe(2);
      await first.close();
      expect(await grab(second, 1)).toBe(constants.WASI_ESUCCESS);
    });

    test("Mouse should start in the middle", async () => {
      const mouse = await open("/dev/input/event1");
      const mice = await open("/dev/input/mice");
      pointer(60, 45);
      pointer(60, 45, 1);
      expect(await events(mouse)).toEqual([
        [2, 0, 10], [2, 1, -5], [0, 0, 0], [1, 0x110, 1], [0, 0, 0],
      ]);
      expect(await bytes(mice)).toEqual([8, 10, 5]);
      expect(await bytes(mice)).toEqual([9, 0, 0]);
    });

    test("PS/2 mouse should turn on its wheel", async () => {
      const mice = await open("/dev/input/mice");
      await mice.write(Uint8Array.of(0xf3, 200, 0xf3, 100, 0xf3, 80, 0xf2).buffer);
      expect(await bytes(mice)).toEqual([0xfa, 3]);
    });

    test("Console should have text and raw modes", async () => {
      const console = await open("/dev/tty0");
      key("keydown", "KeyA", "a");
      key("keydown", "Enter", "Enter");
      expect(await bytes(console)).toEqual([0x61, 0x0a]);
      const mode = Uint8Array.of(2, 0, 0, 0);
      expect(await console.ioctl(KDSKBMODE, mode, 0, KEYBOARD_REQUEST)).toBe(0);
      key("keyup", "KeyA", "a");
      expect(await bytes(console)).toEqual([0x9e]);
    });
  });
});

describe("Test codes of keys", () => {
  test("Codes above 127 should have three bytes", () => {
    expect(mediumRawCodes(183, true)).toEqual([0, 0x81, 0xb7]);
    expect(mediumRawCodes(183, false)).toEqual([0x80, 0x81, 0xb7]);
    expect(scanCodes(103, false)).toEqual([0xe0, 0xc8]);
  });

  test("Text should depend on modifiers", () => {
    const text = (
      name: string,
      ctrlKey = false,
      altKey = false,
      isAltGr = false,
      hasApplicationKeys = false
    ) =>
      keyText({
        key: name,
        ctrlKey,
        altKey,
        shiftKey: false,
        isAltGr,
        hasApplicationKeys,
      });
    expect(text("ö")).toBe("ö");
    expect(text("c", true)).toBe("\x03");
    expect(text("x", false, true)).toBe("\x1bx");
    expect(text("@", true, true, true)).toBe("@");
    expect(text("Shift")).toBe("");
    expect(text("ArrowUp")).toBe("\x1b[A");
    expect(text("ArrowUp", false, false, false, true)).toBe("\x1bOA");
    expect(text("ArrowUp", true)).toBe("\x1b[1;5A");
    expect(text("Delete")).toBe("\x1b[3~");
  });
});
