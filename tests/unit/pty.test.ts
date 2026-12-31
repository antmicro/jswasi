import { describe, test, expect, beforeEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";

const { WASI_ESUCCESS, WASI_EAGAIN, WASI_EIO, WASI_ENOENT } = constants;
const RDWR = constants.WASI_EXT_RIGHTS_STDIN | constants.WASI_EXT_RIGHTS_STDOUT;
const [TCGETS, TCSETS, TIOCGWINSZ, TIOCSWINSZ, TIOCGPTN] = [0x01, 0x02, 0x13, 0x14, 0x30];
const FOREGROUND = 7;

let tfs: TopLevelFs;
let events: number[][];
let signals: number[][];

const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const write = async (desc: Descriptor, data: string | number[]) =>
  (await desc.write(
    typeof data === "string" ? encode(data) : (new Uint8Array(data).buffer as ArrayBuffer),
    1
  )).err;
const read = async (desc: Descriptor) =>
  new TextDecoder().decode((await desc.read(100, 1)).buffer);
const open = (path: string, rights = RDWR) => tfs.open(path, 0, 0, 0, rights, rights, 1);

async function openPty(): Promise<[Descriptor, Descriptor, string]> {
  const { desc: master } = await open("/dev/ptmx");
  const number = new Uint8Array(4);
  expect(await master.ioctl(TIOCGPTN, number, 1)).toBe(WASI_ESUCCESS);
  const path = `/dev/pts/${number[0]}`;
  return [master, (await open(path)).desc, path];
}

beforeEach(async () => {
  events = [];
  signals = [];
  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  await tfs.createDir("/dev");
  await tfs.addMountFs("/dev", await createDeviceFilesystem(new DriverManager(), {
    processInfos: {},
    foregroundProcesses: () => [FOREGROUND],
    stopBackgroundReader: () => false,
    publishEvent: (event: number, pid: number) => events.push([pid, event]),
    sendSignal: (pid: number, signal: number) => signals.push([pid, signal]),
  } as any));
});

describe("Test pseudo-terminals", () => {
  test("Lines should be echoed and sent to the slave", async () => {
    const [master, slave] = await openPty();
    const line = read(slave);
    await write(master, "abć\r");
    expect(await line).toBe("abć\n");
    expect(await read(master)).toBe("abć\r\n");
    await write(slave, "x\ny");
    expect(await read(master)).toBe("x\r\ny");
  });

  test("The master can write parts of a character", async () => {
    const [master, slave] = await openPty();
    for (const byte of new Uint8Array(encode("😀\n"))) await write(master, [byte]);
    expect(await read(slave)).toBe("😀\n");
  });

  test("Raw mode should not change data", async () => {
    const [master, slave] = await openPty();
    const termios = new Uint8Array(60);
    expect(await slave.ioctl(TCGETS, termios, 1)).toBe(WASI_ESUCCESS);
    termios.fill(0, 0, 8);
    termios.fill(0, 12, 16);
    expect(await slave.ioctl(TCSETS, termios, 1)).toBe(WASI_ESUCCESS);
    await write(master, "\x03\r");
    expect(await read(slave)).toBe("\x03\r");
    await write(slave, [0xff, 0x0a]);
    expect(new Uint8Array((await master.read(9)).buffer)).toEqual(new Uint8Array([0xff, 0x0a]));
  });

  test("Control characters and size changes should reach the foreground process", async () => {
    const [master, slave] = await openPty();
    await write(master, "\x03");
    expect(events).toEqual([[FOREGROUND, constants.WASI_EXT_EVENT_SIGINT]]);
    const size = new Uint8Array(new Uint16Array([24, 80, 0, 0]).buffer);
    for (let i = 0; i < 2; i++) await master.ioctl(TIOCSWINSZ, size, 1);
    expect(events.slice(1)).toEqual([[FOREGROUND, constants.WASI_EXT_EVENT_WINCH]]);
    const result = new Uint8Array(8);
    await slave.ioctl(TIOCGWINSZ, result, 1);
    expect(result).toEqual(size);
  });

  test("Closing the slave should end the output", async () => {
    const [master, slave] = await openPty();
    slave.duplicateFd();
    await write(slave, "end");
    await slave.close();
    await master.setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
    expect(await read(master)).toBe("end");
    expect((await master.read(1)).err).toBe(WASI_EAGAIN);
    await slave.close();
    expect((await master.read(1)).err).toBe(WASI_EIO);
  });

  test("Closing the master should hang up the terminal", async () => {
    const [master, slave, path] = await openPty();
    const pending = slave.read(1, 1);
    await master.close();
    expect((await pending).buffer.byteLength).toBe(0);
    expect(signals).toContainEqual([FOREGROUND, constants.WASI_SIGHUP]);
    expect(await write(slave, "x")).toBe(WASI_EIO);
    expect((await open(path)).err).toBe(WASI_ENOENT);
  });

  test("Reading attributes should not open terminals", async () => {
    expect((await open("/dev/ptmx", 0n)).err).toBe(WASI_ESUCCESS);
    const [master, slave, path] = await openPty();
    expect(path).toBe("/dev/pts/0");
    await open(path, 0n);
    await slave.close();
    expect((await master.read(1)).err).toBe(WASI_EIO);
  });

  test("Output should wait for the master", async () => {
    const [master, slave] = await openPty();
    const block = "x".repeat(65536);
    await write(slave, block);
    let isWritten = false;
    const pending = write(slave, "y").then(() => (isWritten = true));
    await Promise.resolve();
    expect(isWritten).toBe(false);
    await master.read(65536);
    await pending;
    expect(await read(master)).toBe("y");
  });
});
