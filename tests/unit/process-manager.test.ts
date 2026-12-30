import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import ProcessManager, { FdTable } from "../../src/process-manager";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import * as constants from "../../src/constants";

// The smallest valid wasm module
const EMPTY_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);

class DummyWorker {
  onmessage: unknown;
  postMessage() {}
  terminate() {}
}

const INIT = 0;
const ANY = -1;
const { WASI_ESUCCESS, WASI_ECHILD, WASI_EXT_WNOHANG } = constants;

const globals = globalThis as any;

async function createManager(): Promise<ProcessManager> {
  const tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  const { desc } = await tfs.open("/program", 0, constants.WASI_O_CREAT);
  await desc.write(EMPTY_MODULE.buffer as ArrayBuffer);
  await desc.close();
  return new ProcessManager("process.js", tfs, new DriverManager());
}

const spawn = (
  manager: ProcessManager,
  parent: number | null,
  lock: Int32Array | null = null
) =>
  manager.spawnProcess(
    parent, lock, "/program", new FdTable({}), ["program"], {}, lock === null, "/"
  );

beforeEach(() => {
  globals.Worker = DummyWorker;
  globals.window = {};
});

afterEach(() => {
  delete globals.Worker;
  delete globals.window;
});

describe("Test waiting for child processes", () => {
  let manager: ProcessManager;

  beforeEach(async () => {
    manager = await createManager();
    expect(await spawn(manager, null)).toBe(INIT);
  });

  test("Waiting without children should return ECHILD", async () => {
    expect(await manager.waitForChild(INIT, ANY, 0)).toEqual({ err: WASI_ECHILD });
  });

  test("Exit code should be kept until the parent waits for it", async () => {
    const pid = await spawn(manager, INIT);
    await manager.terminateProcess(pid, 3);

    const child = { pid, exitCode: 3, signal: 0 };
    expect(await manager.waitForChild(INIT, ANY, 0)).toEqual({ err: WASI_ESUCCESS, child });
    expect(await manager.waitForChild(INIT, ANY, 0)).toEqual({ err: WASI_ECHILD });
  });

  test("Waiting should block until a child terminates", async () => {
    const pid = await spawn(manager, INIT);
    const result = manager.waitForChild(INIT, ANY, 0);
    await manager.terminateProcess(pid, 1);
    expect((await result).child).toEqual({ pid, exitCode: 1, signal: 0 });
  });

  test("WNOHANG should not block and not report running children", async () => {
    const pid = await spawn(manager, INIT);
    expect(await manager.waitForChild(INIT, ANY, WASI_EXT_WNOHANG)).toEqual({
      err: WASI_ESUCCESS,
    });
    await manager.terminateProcess(pid, 1);
    expect((await manager.waitForChild(INIT, ANY, WASI_EXT_WNOHANG)).child?.pid).toBe(pid);
  });

  test("Waiting for a specific child should skip other children", async () => {
    const first = await spawn(manager, INIT);
    const second = await spawn(manager, INIT);
    const result = manager.waitForChild(INIT, second, 0);
    await manager.terminateProcess(first, 1);
    await manager.terminateProcess(second, 2);

    expect((await result).child?.exitCode).toBe(2);
    expect((await manager.waitForChild(INIT, first, 0)).child?.exitCode).toBe(1);
    expect((await manager.waitForChild(INIT, 1234, 0)).err).toBe(WASI_ECHILD);
  });

  test("Children of other processes should not be reported", async () => {
    const child = await spawn(manager, INIT);
    const grandchild = await spawn(manager, child);
    await manager.terminateProcess(grandchild, 1);

    expect((await manager.waitForChild(INIT, grandchild, 0)).err).toBe(WASI_ECHILD);
    expect((await manager.waitForChild(child, grandchild, 0)).child?.exitCode).toBe(1);
  });

  test("Waiters should not block forever when the last child is gone", async () => {
    const pid = await spawn(manager, INIT);
    const first = manager.waitForChild(INIT, ANY, 0);
    const second = manager.waitForChild(INIT, pid, 0);
    await manager.terminateProcess(pid, 0);

    expect((await first).child?.pid).toBe(pid);
    expect((await second).err).toBe(WASI_ECHILD);
  });

  test("Foreground children should be reported only through the lock", async () => {
    const lock = new Int32Array(new SharedArrayBuffer(4));
    lock[0] = -1;
    const pid = await spawn(manager, INIT, lock);
    await manager.terminateProcess(pid, 5);

    expect(lock[0]).toBe(5);
    expect((await manager.waitForChild(INIT, ANY, 0)).err).toBe(WASI_ECHILD);
  });

  test("Signal that killed a process should be reported", async () => {
    const pid = await spawn(manager, INIT);
    manager.publishEvent(constants.WASI_EXT_EVENT_SIGINT, pid);
    expect((await manager.waitForChild(INIT, pid, 0)).child).toEqual({
      pid,
      exitCode: 130,
      signal: 2,
    });
  });

  test("Terminated process should be removed from the children of its parent", async () => {
    const first = await spawn(manager, INIT);
    const second = await spawn(manager, INIT);
    const third = await spawn(manager, INIT);
    await manager.terminateProcess(first);
    expect(manager.processInfos[INIT].children).toEqual([second, third]);
  });

  test("Terminating a process should terminate all of its descendants", async () => {
    const parent = await spawn(manager, INIT);
    await spawn(manager, parent);
    await spawn(manager, await spawn(manager, parent));
    await spawn(manager, parent);
    await manager.terminateProcess(parent);
    expect(Object.keys(manager.processInfos)).toEqual([String(INIT)]);
  });
});
