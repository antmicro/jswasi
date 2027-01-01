import { jest, describe, test, expect, beforeEach } from "@jest/globals";
import { FramebufferMapping } from "../../src/framebuffer-mapping";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import {
  DriverManager,
  major,
} from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { FramebufferDeviceDriver } from "../../src/filesystem/virtual-filesystem/devices/framebuffer";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";

const WIDTH = 8;
const HEIGHT = 4;
const SIZE = WIDTH * HEIGHT * 4;

let driver: FramebufferDeviceDriver;
let tfs: TopLevelFs;
let desc: Descriptor;
let refresh: () => void;
let canvas: any;
let putImageData: any;

const open = () => tfs.open("/dev/fb0");

beforeEach(async () => {
  (globalThis as any).requestAnimationFrame = (callback: () => void) => {
    refresh = callback;
  };
  (globalThis as any).OffscreenCanvas = class {
    getContext = () => canvas.getContext();
  };
  putImageData = jest.fn();
  canvas = {
    width: WIDTH,
    height: HEIGHT,
    getContext: () => ({
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      fillRect: () => {},
      putImageData,
    }),
  };

  const manager = new DriverManager();
  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  await tfs.createDir("/dev");
  await tfs.addMountFs("/dev", await createDeviceFilesystem(manager, undefined as any));
  driver = manager.getDriver(major.MAJ_FRAMEBUFFER) as FramebufferDeviceDriver;
});

describe("Test framebuffer device", () => {
  test("Canvas should get the size of larger modes", async () => {
    await driver.initDevice({ canvas, maxWidth: 16, maxHeight: 16 });
    const framebuffer = driver.framebuffer!;
    const initial = framebuffer.mode;
    const info = framebuffer.variableInfo();
    [info[0], info[1]] = [16, 12];
    expect(framebuffer.setVariableInfo(info)).toBe(constants.WASI_ESUCCESS);
    expect([canvas.width, canvas.height]).toEqual([16, 12]);
    expect(framebuffer.bytes.byteLength).toBe(16 * 12 * 4);
    info[0] = 17;
    expect(framebuffer.setVariableInfo(info)).toBe(constants.WASI_EINVAL);
    framebuffer.restoreMode(initial);
    expect([canvas.width, canvas.height]).toEqual([WIDTH, HEIGHT]);
  });

  test("Device should exist only with a canvas", async () => {
    expect((await open()).err).toBe(constants.WASI_ENOENT);
    expect(await driver.initDevice({ canvas })).toBe(constants.WASI_ESUCCESS);
    expect((await open()).err).toBe(constants.WASI_ESUCCESS);
    expect(await driver.initDevice({ canvas })).toBe(constants.WASI_EBUSY);
    expect(await driver.teardownDevice(0)).toBe(constants.WASI_ESUCCESS);
    expect((await open()).err).toBe(constants.WASI_ENOENT);
  });

  describe("With a canvas", () => {
    beforeEach(async () => {
      await driver.initDevice({ canvas });
      ({ desc } = await open());
    });

    test("Pixels should be drawn only after changes", async () => {
      refresh();
      expect(putImageData).toHaveBeenCalledTimes(1);
      await desc.write(Uint32Array.of(0x112233).buffer);
      refresh();
      refresh();
      expect(putImageData).toHaveBeenCalledTimes(2);
      const [{ data }] = putImageData.mock.calls[1];
      expect([...data.slice(0, 4)]).toEqual([0x11, 0x22, 0x33, 0xff]);
    });

    test("Writes should end with the memory", async () => {
      await desc.seek(-4n, constants.WASI_WHENCE_END);
      expect(await desc.write(new ArrayBuffer(8))).toEqual({ err: 0, written: 4n });
      expect((await desc.write(new ArrayBuffer(8))).err).toBe(constants.WASI_ENOSPC);
      expect((await desc.read(8)).buffer.byteLength).toBe(0);
    });

    test("Screen information should have the size of the canvas", async () => {
      const variable = new Uint32Array(40);
      expect(await desc.ioctl(0, new Uint8Array(variable.buffer))).toBe(0);
      expect([...variable.slice(0, 7)]).toEqual([8, 4, 8, 4, 0, 0, 32]);
      const fixed = new Uint32Array(17);
      expect(await desc.ioctl(2, new Uint8Array(fixed.buffer))).toBe(0);
      expect([fixed[5], fixed[11]]).toEqual([SIZE, WIDTH * 4]);
      expect(await desc.ioctl(2, new Uint8Array(4))).toBe(constants.WASI_ENOBUFS);
    });

    describe("With another mode", () => {
      const info = new Uint32Array(40);
      const bytes = new Uint8Array(info.buffer);
      const setMode = (width: number, height: number, lines: number, bits: number) => {
        info.fill(0);
        info.set([width, height, width, lines, 0, 0, bits]);
        return desc.ioctl(1, bytes);
      };

      test("Mode should be the closest one", async () => {
        expect(await setMode(5, 2, 100, 15)).toBe(0);
        // Lines are aligned to 4 bytes: 12 bytes of 256
        expect([...info.slice(0, 7)]).toEqual([5, 2, 5, 21, 0, 0, 16]);
        expect(await setMode(WIDTH + 1, 2, 2, 8)).toBe(constants.WASI_EINVAL);
      });

      test("Second page should be shown", async () => {
        await setMode(WIDTH, HEIGHT, HEIGHT * 2, 32);
        await desc.pwrite(Uint32Array.of(0x112233).buffer, BigInt(SIZE));
        info[5] = HEIGHT;
        expect(await desc.ioctl(6, bytes)).toBe(0);
        refresh();
        expect([...putImageData.mock.calls.at(-1)[0].data.slice(0, 3)]).toEqual([
          0x11, 0x22, 0x33,
        ]);
        info[5]++;
        expect(await desc.ioctl(6, bytes)).toBe(constants.WASI_EINVAL);
      });

      test("Color map should change the picture", async () => {
        const map = new Uint8Array(14);
        new Uint32Array(map.buffer, 0, 2).set([7, 1]);
        map.set([0, 1, 0, 2, 0, 3], 8);
        expect(await desc.ioctl(5, map)).toBe(constants.WASI_EINVAL);
        await setMode(WIDTH, HEIGHT, HEIGHT, 8);
        expect(await desc.ioctl(5, map)).toBe(0);
        await desc.write(Uint8Array.of(7).buffer);
        refresh();
        expect([...putImageData.mock.calls.at(-1)[0].data.slice(0, 4)]).toEqual([
          1, 2, 3, 255,
        ]);
      });
    });
  });
});

describe("Test framebuffer mapping", () => {
  const ADDRESS = 64;
  let memory: Uint32Array;
  let first: FramebufferMapping;

  const createState = () => new Int32Array(constants.SIGNAL_STATE_SIZE);
  const pixels = () => [
    ...new Uint32Array(driver.framebuffer!.buffer, constants.FRAMEBUFFER_HEADER_SIZE, 4),
  ];

  beforeEach(async () => {
    await driver.initDevice({ canvas });
    memory = new Uint32Array(1024);
    first = new FramebufferMapping(driver.framebuffer!.buffer, createState());
    expect(first.map(memory.buffer, ADDRESS, SIZE)).toBe(constants.WASI_ESUCCESS);
  });

  test("Wrong mappings should be rejected", () => {
    expect(first.map(memory.buffer, ADDRESS, SIZE)).toBe(constants.WASI_EBUSY);
    first.unmap(memory.buffer);
    expect(first.map(memory.buffer, ADDRESS, SIZE * 2 + 1)).toBe(constants.WASI_EINVAL);
  });

  test("Only changes of a process should be copied", () => {
    const otherMemory = new Uint32Array(1024);
    const other = new FramebufferMapping(driver.framebuffer!.buffer, createState());
    other.map(otherMemory.buffer, ADDRESS, SIZE);
    memory[ADDRESS / 4] = 1;
    otherMemory[ADDRESS / 4 + 1] = 2;
    first.copy(memory.buffer);
    other.copy(otherMemory.buffer);
    expect(pixels()).toEqual([1, 2, 0, 0]);
    // Both programs see the picture
    first.copy(memory.buffer);
    for (const words of [memory, otherMemory])
      expect([...words.slice(ADDRESS / 4, ADDRESS / 4 + 2)]).toEqual([1, 2]);
  });

  test("Pictures that are not complete should not be shown", () => {
    const header = new Int32Array(driver.framebuffer!.buffer, 0, 2);
    refresh();
    putImageData.mockClear();
    memory[ADDRESS / 4] = 1;
    first.copy(memory.buffer);
    header[constants.FRAMEBUFFER_COPIES]++;
    refresh();
    expect(putImageData).not.toHaveBeenCalled();
    header[constants.FRAMEBUFFER_COPIES]--;
    refresh();
    expect(putImageData).toHaveBeenCalledTimes(1);

    // The process was killed while it copied
    header[constants.FRAMEBUFFER_COPIES]++;
    driver.framebuffer!.changed();
    for (let i = 0; i < 10; i++) refresh();
    expect(putImageData).toHaveBeenCalledTimes(2);
    expect(header[constants.FRAMEBUFFER_COPIES]).toBe(0);
  });

  test("Forked process should not restore the old picture", () => {
    memory[ADDRESS / 4] = 1;
    first.copy(memory.buffer);
    const copy = memory.slice();
    const state = createState();
    state[constants.FRAMEBUFFER_MAPPING_ADDRESS] = ADDRESS;
    state[constants.FRAMEBUFFER_MAPPING_LENGTH] = SIZE / 4;
    const child = new FramebufferMapping(driver.framebuffer!.buffer, state);
    child.inherit(copy.buffer);
    memory[ADDRESS / 4] = 3;
    first.copy(memory.buffer);
    child.copy(copy.buffer);
    expect(pixels()).toEqual([3, 0, 0, 0]);
  });
});
