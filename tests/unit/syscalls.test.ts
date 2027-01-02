import { describe, test, expect, beforeEach, afterEach, jest } from "@jest/globals";
import ProcessManager, { DescriptorEntry, FdTable } from "../../src/process-manager";
import syscallCallback from "../../src/syscalls";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import * as constants from "../../src/constants";

const EMPTY_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
const { WASI_ESUCCESS, WASI_EBADF, WASI_EINVAL, WASI_ENOTTY, WASI_ESPIPE } = constants;
const globals = globalThis as any;

class DummyWorker {
  static messages: any[] = [];
  postMessage(message: any) {
    if (message[0] !== "clock") DummyWorker.messages.push(message);
  }
  terminate() {}
}

let manager: ProcessManager;
let tfs: TopLevelFs;

// Do what a process does in its worker, returns the value of the lock
async function syscall(name: string, args: any, size = 8, input?: Uint8Array) {
  const sharedBuffer = new SharedArrayBuffer(4 + size);
  const lock = new Int32Array(sharedBuffer, 0, 1);
  lock[0] = -1;
  if (input !== undefined) new Uint8Array(sharedBuffer, 8, input.length).set(input);
  await syscallCallback(
    { data: [0, name, { sharedBuffer, ...args }] } as MessageEvent,
    manager
  );
  return { err: lock[0], sharedBuffer };
}

beforeEach(async () => {
  globals.Worker = DummyWorker;
  globals.window = {};
  DummyWorker.messages = [];

  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  await tfs.createDir("/dev");
  await tfs.addMountFs("/dev", await createDeviceFilesystem(new DriverManager(), undefined));

  const { desc } = await tfs.open("/program", 0, constants.WASI_O_CREAT);
  await desc.write(EMPTY_MODULE.buffer as ArrayBuffer);

  manager = new ProcessManager("process.js", tfs, new DriverManager());
  await manager.spawnProcess(
    null, null, "/program", new FdTable({}), ["program"], { FOO: "1", BAR: "2" }, false, "/"
  );
});

afterEach(() => {
  delete globals.Worker;
  delete globals.window;
  jest.restoreAllMocks();
});

async function open(path: string, oflags = 0, rights = constants.WASI_RIGHTS_ALL) {
  const { desc } = await tfs.open(path, 0, oflags, 0, rights, rights);
  const { fds } = manager.processInfos[0];
  return fds.addFile(desc);
}

describe("Test fd_write and fd_pwrite", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const write = async (fd: number, text: string, offset?: bigint) => {
    const input = encode(text);
    const name = offset === undefined ? "fd_write" : "fd_pwrite";
    const { err, sharedBuffer } = await syscall(
      name, { fd, size: input.length, offset }, 4 + input.length, input
    );
    return { err, written: new Int32Array(sharedBuffer, 4, 1)[0] };
  };
  const contents = async (path: string) =>
    new TextDecoder().decode((await (await tfs.open(path)).desc.arrayBuffer()).buffer);

  test("fd_pwrite should write at the offset and not move the cursor", async () => {
    const fd = await open("/file", constants.WASI_O_CREAT);
    expect(await write(fd, "0123456789")).toEqual({ err: WASI_ESUCCESS, written: 10 });
    expect(await write(fd, "ab", 3n)).toEqual({ err: WASI_ESUCCESS, written: 2 });
    expect(await write(fd, "x", 0n)).toEqual({ err: WASI_ESUCCESS, written: 1 });
    expect(await write(fd, "end")).toEqual({ err: WASI_ESUCCESS, written: 3 });
    expect(await contents("/file")).toBe("x12ab56789end");
  });

  test("fd_pwrite past the end of a file should fill the gap with zeros", async () => {
    const fd = await open("/file", constants.WASI_O_CREAT);
    await write(fd, "ab");
    await write(fd, "cd", 5n);
    expect(await contents("/file")).toBe("ab\0\0\0cd");
  });

  test("fd_pwrite should report errors", async () => {
    const fd = await open("/file", constants.WASI_O_CREAT);
    expect((await write(fd, "a", -1n)).err).toBe(WASI_EINVAL);
    expect((await write(1234, "a", 0n)).err).toBe(WASI_EBADF);

    await tfs.mknodat(undefined, "/dev/fifo", -1, -1);
    const fifo = await open("/dev/fifo", 0, constants.WASI_EXT_RIGHTS_STDOUT);
    expect((await write(fifo, "a", 0n)).err).toBe(WASI_ESPIPE);
  });
});

describe("Test fd_filestat_set_size", () => {
  const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
  const setSize = async (fd: number, size: bigint) =>
    (await syscall("fd_filestat_set_size", { fd, size }, 0)).err;

  test("File should shrink and grow", async () => {
    const fd = await open("/file", constants.WASI_O_CREAT);
    const { desc } = manager.processInfos[0].fds.getFdEntry(fd);
    const contents = async () => new TextDecoder().decode((await desc.arrayBuffer()).buffer);
    await desc.write(encode("0123456789"));

    expect(await setSize(fd, 4n)).toBe(WASI_ESUCCESS);
    expect(await contents()).toBe("0123");
    expect((await desc.getFilestat()).filestat.size).toBe(4n);

    expect(await setSize(fd, 6n)).toBe(WASI_ESUCCESS);
    expect(await contents()).toBe("0123\0\0");

    // the cursor does not change
    await desc.write(encode("x"));
    expect(await contents()).toBe("0123\0\0\0\0\0\0x");

    expect(await setSize(fd, 0n)).toBe(WASI_ESUCCESS);
    expect(await setSize(fd, 100_000n)).toBe(WASI_ESUCCESS);
    expect((await desc.getFilestat()).filestat.size).toBe(100_000n);
  });

  test("Errors should be reported", async () => {
    expect(await setSize(1234, 0n)).toBe(WASI_EBADF);
    expect(await setSize(await open("/dev"), 0n)).toBe(WASI_EINVAL);
    expect(await setSize(await open("/program"), -1n)).toBe(WASI_EINVAL);
    const readonly = await open("/program", 0, constants.WASI_EXT_RIGHTS_STDIN);
    expect(await setSize(readonly, 0n)).toBe(WASI_EINVAL);
  });
});

describe("Test ioctl", () => {
  const ioctl = async (fd: number, command: number, size: number) =>
    (await syscall("ioctl", { fd, command }, size)).err;

  test("ioctl on a closed descriptor should return EBADF", async () => {
    expect(await ioctl(1234, 1, 4)).toBe(WASI_EBADF);
  });

  test("ioctl on a file should return ENOTTY", async () => {
    expect(await ioctl(await open("/program"), 1, 60)).toBe(WASI_ENOTTY);
  });

  test("Terminal requests should not change the mode of a fifo", async () => {
    await tfs.mknodat(undefined, "/dev/fifo", -1, -1);
    const fd = await open("/dev/fifo", 0, constants.WASI_EXT_RIGHTS_STDIN);
    const { desc } = manager.processInfos[0].fds.getFdEntry(fd);
    const setMode = jest.spyOn((desc as any).ino, "setMode");

    expect(await ioctl(fd, 1, 60)).toBe(WASI_ENOTTY); // TCGETS
    expect(await ioctl(fd, 3, 60)).toBe(WASI_ENOTTY); // TCSETSW
    expect(await ioctl(fd, 0x0f, 4)).toBe(WASI_ENOTTY); // TIOCGPGRP
    expect(setMode).not.toHaveBeenCalled();
    expect(await ioctl(fd, 3, 4)).toBe(WASI_ESUCCESS); // FIFOSPIPE
    expect(setMode).toHaveBeenCalledTimes(1);
  });
});

describe("Test spawn", () => {
  const spawn = async (options: any) => {
    DummyWorker.messages = [];
    await syscall("spawn", {
      path: "/program", args: ["a", "b"], env: {}, background: true, redirects: [], ...options,
    });
    const [message] = DummyWorker.messages;
    return message[3];
  };

  test("argv[0] should be the name of the program by default", async () => {
    expect(await spawn({})).toEqual(["program", "a", "b"]);
  });

  test("argv[0] should be configurable", async () => {
    expect(await spawn({ argv0: "-sh" })).toEqual(["-sh", "a", "b"]);
    expect(await spawn({ argv0: "" })).toEqual(["", "a", "b"]);
  });
});

describe("Test fd_prestat_get", () => {
  const prestat = async (fd: number) => (await syscall("fd_prestat_get", { fd })).err;

  test("Only an open directory should be reported", async () => {
    const { fds } = manager.processInfos[0];
    if (fds.getDesc(3) !== undefined) fds.freeFd(3);
    expect(await prestat(3)).toBe(WASI_EBADF);

    fds.setFd(3, fds.getFdEntry(await open("/program")));
    expect(await prestat(3)).toBe(WASI_EBADF);

    fds.freeFd(3);
    fds.setFd(3, fds.getFdEntry(await open("/")));
    expect(await prestat(3)).toBe(WASI_ESUCCESS);
    expect(await prestat(4)).toBe(WASI_EBADF);
  });
});

test("exec should close the descriptors of the replaced process", async () => {
  await open("/program");
  const { fds } = manager.processInfos[0];
  const spawn = (exec: boolean) => syscall("spawn", {
    path: "/program", args: [], env: {}, background: !exec, redirects: [], exec,
  });
  await spawn(false);
  expect(manager.processInfos[0].fds).toBe(fds);
  const close = jest.spyOn(fds.getDesc(0), "close");
  await spawn(true);
  expect(close).toHaveBeenCalled();
  expect(Object.keys(manager.processInfos[0].fds.fdt)).toEqual([]);
});

test("path_link should fail", async () => {
  const fd = await open("/");
  const link = { oldPath: "program", newFd: fd, newPath: "link" };
  expect((await syscall("path_link", { oldFd: fd, ...link })).err).toBe(constants.WASI_EPERM);
  expect((await syscall("path_link", { oldFd: 99, ...link })).err).toBe(WASI_EBADF);
});

test("Files should not be created in a missing directory", async () => {
  const create = async (path: string) => (await tfs.open(path, 0, constants.WASI_O_CREAT)).err;
  expect(await create("/missing/file")).toBe(constants.WASI_ENOENT);
  expect((await tfs.open("/missing")).err).toBe(constants.WASI_ENOENT);
});
