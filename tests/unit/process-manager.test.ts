import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import ProcessManager, { FdTable } from "../../src/process-manager";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { AbstractTermiosTerminal, Winsize } from "../../src/filesystem/virtual-filesystem/terminals/terminal";
import * as termios from "../../src/filesystem/virtual-filesystem/terminals/termios";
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

    const child = { pid, pgid: INIT, exitCode: 3, signal: 0 };
    expect(await manager.waitForChild(INIT, ANY, 0)).toEqual({ err: WASI_ESUCCESS, child });
    expect(await manager.waitForChild(INIT, ANY, 0)).toEqual({ err: WASI_ECHILD });
  });

  test("Waiting should block until a child terminates", async () => {
    const pid = await spawn(manager, INIT);
    const result = manager.waitForChild(INIT, ANY, 0);
    await manager.terminateProcess(pid, 1);
    expect((await result).child).toMatchObject({ pid, exitCode: 1, signal: 0 });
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
    expect((await manager.waitForChild(INIT, pid, 0)).child).toMatchObject({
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

  test("Background children should outlive their parent", async () => {
    const parent = await spawn(manager, INIT);
    const child = await spawn(manager, parent);
    const grandchild = await spawn(manager, child);
    await manager.terminateProcess(parent);

    expect(manager.processInfos[child].parentId).toBe(INIT);
    expect(manager.processInfos[grandchild].parentId).toBe(child);
    expect(manager.processInfos[INIT].children).toEqual([child]);
  });

  test("Init should not have to wait for the processes it took over", async () => {
    const parent = await spawn(manager, INIT);
    const child = await spawn(manager, parent);
    await manager.terminateProcess(parent);
    expect((await manager.waitForChild(INIT, ANY, 0)).child?.pid).toBe(parent);
    expect((await manager.waitForChild(INIT, ANY, 0)).err).toBe(WASI_ECHILD);

    await manager.terminateProcess(child);
    expect(manager.processInfos[INIT].exitedChildren).toEqual([]);
    expect(manager.processInfos[INIT].children).toEqual([]);
  });

  test("Foreground children and threads should terminate with their parent", async () => {
    const parent = await spawn(manager, INIT);
    const child = await spawn(manager, parent, new Int32Array(new SharedArrayBuffer(4)));
    await spawn(manager, child, new Int32Array(new SharedArrayBuffer(4)));
    await manager.spawnThread(parent, undefined, 0);
    await manager.terminateProcess(parent);
    expect(Object.keys(manager.processInfos)).toEqual([String(INIT)]);
  });

  test("All processes should terminate with init", async () => {
    const parent = await spawn(manager, INIT);
    await spawn(manager, parent);
    await spawn(manager, await spawn(manager, parent));
    await manager.terminateProcess(parent);
    await manager.terminateProcess(INIT);
    expect(manager.processInfos).toEqual({});
  });
});

describe("Test process groups", () => {
  class DummyTerminal extends AbstractTermiosTerminal {
    constructor() {
      super({
        iFlag: 0,
        oFlag: 0,
        cFlag: termios.CREAD,
        lFlag: termios.ISIG | termios.ICANON,
        cc: termios.defaultControlChars(),
      });
    }
    protected printTerminal() {}
    protected moveCursorRight() {}
    protected moveCursorLeft() {}
    protected removeFromCursorToLeft() {}
    getScreenSize(): Winsize {
      return { cellsWidth: 80, cellsHeight: 24, pxWidth: 0, pxHeight: 0 };
    }
  }

  const TTY = { maj: 1, min: 0 };
  let manager: ProcessManager;
  let terminal: DummyTerminal;
  let shell: number;

  const alive = () => Object.keys(manager.processInfos).map(Number);
  const press = (key: string) => terminal.processTerminalInput(manager, key);

  beforeEach(async () => {
    manager = await createManager();
    terminal = new DummyTerminal();
    manager.driverManager.getDriver = () => ({ terminals: { 0: terminal } }) as any;
    await manager.spawnProcess(
      null, null, "/program", new FdTable({}), ["program"], {}, false, "/", TTY, true
    );
    shell = await spawn(manager, INIT);
  });

  test("Process group should be inherited", async () => {
    expect(manager.setProcessGroup(shell, 0, 0)).toBe(WASI_ESUCCESS);
    const child = await spawn(manager, shell);
    expect(manager.processInfos[child].pgid).toBe(shell);
    expect(manager.processInfos[INIT].pgid).toBe(INIT);
  });

  test("Only the group of the caller and its children can be changed", async () => {
    const child = await spawn(manager, shell);
    expect(manager.setProcessGroup(shell, child, 0)).toBe(WASI_ESUCCESS);
    expect(manager.setProcessGroup(INIT, child, 0)).toBe(constants.WASI_ESRCH);
    expect(manager.setProcessGroup(shell, 1234, 0)).toBe(constants.WASI_ESRCH);
  });

  test("Waiting for a process group should skip other children", async () => {
    const first = await spawn(manager, shell);
    const second = await spawn(manager, shell);
    manager.setProcessGroup(shell, second, 0);
    await manager.terminateProcess(first);
    await manager.terminateProcess(second);
    expect((await manager.waitForChild(shell, -second, 0)).child?.pid).toBe(second);
    expect((await manager.waitForChild(shell, 0, 0)).child?.pid).toBe(first);
  });

  test("Interrupt should reach a single process if no group was set", async () => {
    const first = await spawn(manager, shell);
    const second = await spawn(manager, shell);
    press("\x03");
    expect(alive()).toEqual([INIT, shell, first]);
    expect(terminal.foregroundPid).toBe(shell);
    expect(second).toBeDefined();
  });

  test("Background process should not take the terminal when it terminates", async () => {
    const background = await spawn(manager, shell);
    const lock = new Int32Array(new SharedArrayBuffer(4));
    const foreground = await spawn(manager, shell, lock);
    await manager.terminateProcess(background);
    expect(terminal.foregroundPid).toBe(foreground);

    press("\x03");
    expect(alive()).toEqual([INIT, shell]);
    expect(terminal.foregroundPid).toBe(shell);
  });

  test("Interrupt should reach the whole foreground group and nothing else", async () => {
    const background = await spawn(manager, shell);
    manager.setProcessGroup(shell, background, 0);
    const first = await spawn(manager, shell);
    manager.setProcessGroup(shell, first, 0);
    const second = await spawn(manager, shell);
    manager.setProcessGroup(shell, second, first);

    terminal.foregroundGroup = { pgid: first, owner: shell };
    press("\x03");
    expect(alive()).toEqual([INIT, shell, background]);

    // the group is empty now, nothing should happen
    press("\x03");
    expect(alive()).toEqual([INIT, shell, background]);
  });

  test("Interrupt should work if a parent and its child are in the group", async () => {
    const parent = await spawn(manager, shell);
    manager.setProcessGroup(shell, parent, 0);
    await spawn(manager, parent);
    terminal.foregroundGroup = { pgid: parent, owner: shell };
    press("\x03");
    expect(alive()).toEqual([INIT, shell]);
  });

  test("End of file should reach all readers in the foreground group", async () => {
    const reader = await spawn(manager, shell);
    manager.setProcessGroup(shell, reader, 0);
    const last = await spawn(manager, shell);
    manager.setProcessGroup(shell, last, reader);
    terminal.foregroundGroup = { pgid: reader, owner: shell };

    const read = new Promise<{ buffer: ArrayBuffer }>((resolve) =>
      terminal.bufRequestQueue.push({ len: 16, pid: reader, resolve })
    );
    press("\x04");
    expect((await read).buffer.byteLength).toBe(0);
  });

  test("Process taken over by init should not keep the terminal", async () => {
    const parent = await spawn(manager, shell);
    await spawn(manager, parent);
    await manager.terminateProcess(parent);
    expect(terminal.foregroundPid).toBe(shell);
  });

  test("Foreground group should be reset when its owner terminates", async () => {
    terminal.foregroundGroup = { pgid: shell, owner: shell };
    await manager.terminateProcess(shell);
    expect(terminal.foregroundGroup).toBeNull();
    expect(manager.foregroundProcesses(terminal)).toEqual([INIT]);
  });
});
