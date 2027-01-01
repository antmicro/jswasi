import { jest, describe, test, expect, beforeEach } from "@jest/globals";
import ProcessManager, { FdTable } from "../../src/process-manager";
import syscallCallback from "../../src/syscalls";
import { getWasmImportedMemoryInfo } from "../../src/memory-import";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import * as constants from "../../src/constants";

const EMPTY_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);

let manager: ProcessManager;
let process: number;
let threads: number[];

const call = (id: number, action: string, data: any) =>
  syscallCallback({ data: [id, action, data] } as MessageEvent, manager);
const running = () => Object.keys(manager.processInfos).map(Number);

beforeEach(async () => {
  (globalThis as any).Worker = class {
    postMessage = jest.fn();
    terminate = jest.fn();
  };
  const tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  const { desc } = await tfs.open("/program", 0, constants.WASI_O_CREAT);
  await desc.write(EMPTY_MODULE.buffer);
  manager = new ProcessManager("process.js", tfs, new DriverManager());

  const spawn = (parent: number | null) =>
    manager.spawnProcess(parent, null, "/program", new FdTable({}), ["program"], {}, false, "/");
  process = await spawn(await spawn(null));
  threads = [
    await manager.spawnThread(process, null as any, 0),
    await manager.spawnThread(process, null as any, 0),
  ];
});

describe("Test threads", () => {
  test("Thread of a thread should belong to the process", async () => {
    const thread = await manager.spawnThread(threads[0], null as any, 0);
    expect(manager.processInfos[thread].tgid).toBe(process);
    expect(manager.processInfos[process].children).toContain(thread);
  });

  test("Thread that ends should not stop the process", async () => {
    await call(threads[0], "thread_exit", undefined);
    expect(running()).toEqual([0, process, threads[1]]);
    const { signalState } = manager.processInfos[process];
    expect(signalState[constants.PROCESS_STATE_TERMINATED]).toBe(0);
  });

  test("Exit from a thread should stop the process", async () => {
    const workers = [process, ...threads].map((id) => manager.processInfos[id].worker);
    await call(threads[0], "proc_exit", 7);
    expect(running()).toEqual([0]);
    workers.forEach(({ terminate }) => expect(terminate).toHaveBeenCalled());
    expect(manager.processInfos[0].exitedChildren).toMatchObject([
      { pid: process, exitCode: 7 },
    ]);
  });

  test("Threads should have the ID of their process", async () => {
    const sharedBuffer = new SharedArrayBuffer(8);
    await call(threads[0], "getpid", { sharedBuffer });
    expect(new Int32Array(sharedBuffer)[1]).toBe(process);
  });

  test("Signal should interrupt a thread if the main thread does not wait", async () => {
    const info = manager.processInfos[process];
    info.caughtSignals = 1 << constants.WASI_SIGTERM;
    const interrupt = jest.fn();
    manager.processInfos[threads[1]].interrupt = interrupt;
    manager.sendSignal(process, constants.WASI_SIGTERM);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(manager.processInfos[threads[1]].pendingSignals).toBe(info.caughtSignals);
  });

  test("Limits of a shared memory should be read from the program", () => {
    // Imports: env.memory, shared, from 17 to 16384 pages
    const imports = [1, 3, 0x65, 0x6e, 0x76, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 2, 3, 17, 0x80, 0x80, 1];
    const program = Uint8Array.of(...EMPTY_MODULE, 2, imports.length, ...imports);
    expect(getWasmImportedMemoryInfo(program.buffer)).toEqual({
      pages: 17,
      maximum: 16384,
      isShared: true,
    });
  });
});
