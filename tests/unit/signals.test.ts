import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import ProcessManager, { FdTable } from "../../src/process-manager";
import syscallCallback from "../../src/syscalls";
import { EventSource } from "../../src/devices";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { fifoMode } from "../../src/filesystem/virtual-filesystem/devices/fifo";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import * as constants from "../../src/constants";

const EMPTY_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
const {
  WASI_ESUCCESS, WASI_EINTR, WASI_EINVAL, WASI_ENOTSUP, WASI_ESRCH,
  WASI_SIGINT, WASI_SIGKILL, WASI_SIGTERM, WASI_SIGCHLD, WASI_SIGSTOP, WASI_SIGUSR1, WASI_SIGWINCH,
} = constants;
const INIT = 0;
const globals = globalThis as any;
const bit = (...signals: number[]) => signals.reduce((mask, signal) => mask | (1 << signal), 0);

let manager: ProcessManager;
let tfs: TopLevelFs;
let pid: number;

// Do what a process does in its worker
async function syscall(id: number, name: string, args: any = {}, size = 16) {
  const sharedBuffer = new SharedArrayBuffer(4 + size);
  new Int32Array(sharedBuffer, 0, 1)[0] = -1;
  await syscallCallback({ data: [id, name, { sharedBuffer, ...args }] } as MessageEvent, manager);
  return { err: new Int32Array(sharedBuffer, 0, 1)[0], out: new Uint32Array(sharedBuffer, 4, size / 4) };
}

const spawn = (parent: number | null, lock: Int32Array | null = null) =>
  manager.spawnProcess(
    parent, lock, "/program", new FdTable({}), ["program"], {}, lock === null, "/"
  );
const kill = async (processId: number, signalNumber: number) =>
  (await syscall(INIT, "kill", { processId, signalNumber })).err;
const setActions = (id: number, caught: number, ignored = 0) =>
  syscall(id, "signal_actions", { caught, ignored });
const takeSignals = async (id: number, wait = false) =>
  (await syscall(id, "take_signals", { wait })).out[0];
const status = async (id: number) => (await manager.waitForChild(INIT, id, 0)).child;
const isAlive = (id: number) => manager.processInfos[id] !== undefined;

async function openFifo(id: number, path: string, rights: bigint) {
  await tfs.mknodat(undefined, path, -1, -1);
  const { desc } = await tfs.open(path, 0, 0, 0, rights, rights);
  return { desc, fd: manager.processInfos[id].fds.addFile(desc) };
}

beforeEach(async () => {
  globals.Worker = class {
    postMessage() {}
    terminate() {}
  };
  globals.window = {};

  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  await tfs.createDir("/dev");
  await tfs.addMountFs("/dev", await createDeviceFilesystem(new DriverManager(), undefined));
  const { desc } = await tfs.open("/program", 0, constants.WASI_O_CREAT);
  await desc.write(EMPTY_MODULE.buffer as ArrayBuffer);

  manager = new ProcessManager("process.js", tfs, new DriverManager());
  await spawn(null);
  await spawn(INIT); // group 1 can not be the target of kill, -1 is special
  pid = await spawn(INIT);
});

afterEach(() => {
  delete globals.Worker;
  delete globals.window;
});

describe("Test default signal actions", () => {
  test("Signal should terminate a process and be reported to the parent", async () => {
    expect(await kill(pid, WASI_SIGTERM)).toBe(WASI_ESUCCESS);
    expect(await status(pid)).toMatchObject({ exitCode: 143, signal: WASI_SIGTERM });
  });

  test("Some signals should be ignored", async () => {
    for (const signal of [0, WASI_SIGCHLD, WASI_SIGWINCH, constants.WASI_SIGCONT])
      expect(await kill(pid, signal)).toBe(WASI_ESUCCESS);
    expect(isAlive(pid)).toBe(true);
  });

  test("Errors should be reported", async () => {
    expect(await kill(1234, WASI_SIGTERM)).toBe(WASI_ESRCH);
    expect(await kill(1234, 0)).toBe(WASI_ESRCH);
    expect(await kill(pid, 100)).toBe(WASI_EINVAL);
    expect(await kill(pid, WASI_SIGSTOP)).toBe(WASI_ENOTSUP);
    expect(isAlive(pid)).toBe(true);
  });

  test("Init should be protected from signals without a handler", async () => {
    await kill(INIT, WASI_SIGTERM);
    expect(isAlive(INIT)).toBe(true);
  });

  test("Signal to a process group should reach all its processes", async () => {
    manager.setProcessGroup(INIT, pid, 0);
    const child = await spawn(pid);
    const other = await spawn(INIT);
    expect(await kill(-pid, WASI_SIGTERM)).toBe(WASI_ESUCCESS);
    expect([pid, child, other].map(isAlive)).toEqual([false, false, true]);
    expect(await kill(-pid, WASI_SIGTERM)).toBe(WASI_ESRCH);
  });
});

describe("Test caught and ignored signals", () => {
  test("Process should see pending signals in the shared memory", async () => {
    const { signalState } = manager.processInfos[pid];
    await setActions(pid, bit(WASI_SIGTERM));
    expect(signalState[constants.SIGNAL_STATE_PENDING]).toBe(0);
    await kill(pid, WASI_SIGTERM);
    expect(signalState[constants.SIGNAL_STATE_PENDING]).toBe(bit(WASI_SIGTERM));
    await takeSignals(pid);
    expect(signalState[constants.SIGNAL_STATE_PENDING]).toBe(0);
  });

  test("Caught signals should be collected until the process takes them", async () => {
    await setActions(pid, bit(WASI_SIGTERM, WASI_SIGUSR1));
    await kill(pid, WASI_SIGTERM);
    await kill(pid, WASI_SIGTERM);
    await kill(pid, WASI_SIGUSR1);
    expect(await takeSignals(pid)).toBe(bit(WASI_SIGTERM, WASI_SIGUSR1));
    expect(await takeSignals(pid)).toBe(0);
  });

  test("Ignored signals should have no effect", async () => {
    await setActions(pid, 0, bit(WASI_SIGTERM));
    await kill(pid, WASI_SIGTERM);
    expect(await takeSignals(pid)).toBe(0);
  });

  test("SIGKILL can not be caught or ignored", async () => {
    await setActions(pid, ~0, ~0);
    await kill(pid, WASI_SIGKILL);
    expect(isAlive(pid)).toBe(false);
  });

  test("Previous actions should be returned", async () => {
    await setActions(pid, bit(WASI_SIGTERM), bit(31));
    const { out } = await syscall(pid, "signal_actions");
    expect([...out.slice(0, 2)]).toEqual([bit(WASI_SIGTERM), 2 ** 31]);
    await kill(pid, WASI_SIGTERM);
    expect(isAlive(pid)).toBe(true);
  });

  test("Child should inherit ignored signals but not handlers", async () => {
    await setActions(pid, bit(WASI_SIGTERM), bit(WASI_SIGUSR1));
    const child = manager.processInfos[await spawn(pid)];
    expect(child.ignoredSignals).toBe(bit(WASI_SIGUSR1));
    expect(child.caughtSignals).toBe(0);
  });

  test("Ignored signals of a child should be configurable", async () => {
    await setActions(pid, 0, bit(WASI_SIGUSR1));
    const { out } = await syscall(pid, "spawn", {
      path: "/program", args: [], env: {}, background: true, redirects: [], ignoredSignals: bit(WASI_SIGINT),
    });
    expect(manager.processInfos[out[0]].ignoredSignals).toBe(bit(WASI_SIGINT));
  });

  test("Parent should get SIGCHLD if it catches it", async () => {
    await setActions(INIT, bit(WASI_SIGCHLD));
    await manager.terminateProcess(pid, 0);
    expect(await takeSignals(INIT)).toBe(bit(WASI_SIGCHLD));
  });
});

describe("Test interrupting syscalls", () => {
  const RUNNING = Symbol();
  const state = (promise: Promise<unknown>) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(RUNNING), 5))]);

  async function expectInterrupted(call: Promise<{ err: number }>, signal = WASI_SIGTERM) {
    expect(await state(call)).toBe(RUNNING);
    await kill(pid, signal);
    expect((await call).err).toBe(WASI_EINTR);
    expect(await takeSignals(pid)).toBe(bit(signal));
  }

  beforeEach(() => setActions(pid, bit(WASI_SIGTERM)));

  test("Interrupted read should not take data from a fifo", async () => {
    const { fd } = await openFifo(pid, "/dev/fifo", constants.WASI_EXT_RIGHTS_STDIN);
    const { desc } = await openFifo(pid, "/dev/fifo", constants.WASI_EXT_RIGHTS_STDOUT);
    await expectInterrupted(syscall(pid, "fd_read", { fd, len: 4 }));

    await desc.write(Uint8Array.of(1, 2).buffer as ArrayBuffer);
    const { err, out } = await syscall(pid, "fd_read", { fd, len: 4 });
    expect([err, out[0]]).toEqual([WASI_ESUCCESS, 2]);
  });

  test("Interrupted write should not put data to a pipe", async () => {
    const { desc } = await openFifo(pid, "/dev/fifo", constants.WASI_EXT_RIGHTS_STDIN);
    const { fd, desc: writer } = await openFifo(pid, "/dev/fifo", constants.WASI_EXT_RIGHTS_STDOUT);
    await desc.ioctl(fifoMode.PIPE, Uint8Array.of(1));
    await writer.write(new ArrayBuffer(1 << 16));
    await expectInterrupted(syscall(pid, "fd_write", { fd, size: 4 }));

    expect((await desc.read(1 << 17)).buffer.byteLength).toBe(1 << 16);
    await writer.close();
    expect((await desc.read(1 << 17)).buffer.byteLength).toBe(0);
  });

  test("Sleep should be interrupted", async () => {
    const subs = [{ userdata: 1n, eventType: constants.WASI_EVENTTYPE_CLOCK, event: { timeout: 100_000_000n } }];
    const eventBuf = new SharedArrayBuffer(32);
    await expectInterrupted(syscall(pid, "poll_oneoff", { subs, eventBuf }));
    expect((await syscall(pid, "poll_oneoff", { subs, eventBuf })).err).toBe(WASI_ESUCCESS);
  });

  test("Waiting for children should be interrupted", async () => {
    const child = await spawn(pid);
    await expectInterrupted(syscall(pid, "waitpid", { pid: -1, options: 0 }));
    await manager.terminateProcess(child, 1);
    expect((await syscall(pid, "waitpid", { pid: -1, options: 0 })).out[0]).toBe(child);
  });

  test("Waiting for a signal should end when it arrives", async () => {
    const wait = takeSignals(pid, true);
    expect(await state(wait)).toBe(RUNNING);
    await kill(pid, WASI_SIGTERM);
    expect(await wait).toBe(bit(WASI_SIGTERM));
  });

  test("Blocking syscalls should not start if there is a pending signal", async () => {
    await kill(pid, WASI_SIGTERM);
    const { fd } = await openFifo(pid, "/dev/fifo", constants.WASI_EXT_RIGHTS_STDIN);
    expect((await syscall(pid, "fd_read", { fd, len: 4 })).err).toBe(WASI_EINTR);
    expect((await syscall(pid, "getpid")).err).toBe(WASI_ESUCCESS);
  });
});

describe("Test events from terminals", () => {
  test("Process that handles SIGINT should get a signal", async () => {
    await setActions(pid, bit(WASI_SIGINT, WASI_SIGWINCH));
    manager.publishEvent(constants.WASI_EXT_EVENT_SIGINT, pid);
    manager.publishEvent(constants.WASI_EXT_EVENT_WINCH, pid);
    expect(await takeSignals(pid)).toBe(bit(WASI_SIGINT, WASI_SIGWINCH));
  });

  test("Process with an event source should still get events", async () => {
    const mask = constants.WASI_EXT_EVENT_SIGINT | constants.WASI_EXT_EVENT_WINCH;
    const source = new EventSource(0, constants.WASI_RIGHTS_ALL, constants.WASI_RIGHTS_ALL, mask);
    manager.attachSigint(manager.processInfos[pid].fds.addFile(source), pid);

    manager.publishEvent(mask, pid);
    expect(source.obtainEvents(mask)).toBe(mask);
    await kill(pid, WASI_SIGINT);
    expect(source.obtainEvents(mask)).toBe(constants.WASI_EXT_EVENT_SIGINT);
    expect(isAlive(pid)).toBe(true);
  });
});

describe("Test exec", () => {
  let child: number;

  beforeEach(async () => {
    const { out } = await syscall(pid, "spawn", {
      path: "/program", args: [], env: {}, background: false, redirects: [], exec: true,
    });
    child = out[0];
  });

  test("Process should terminate like the program that replaced it", async () => {
    await manager.terminateProcess(child, 7);
    expect(isAlive(pid)).toBe(false);
    expect(await status(pid)).toMatchObject({ pid, exitCode: 7, signal: 0 });
  });

  test("Signals should reach the program that replaced a process", async () => {
    await setActions(child, bit(WASI_SIGTERM));
    await kill(pid, WASI_SIGTERM);
    expect(await takeSignals(child)).toBe(bit(WASI_SIGTERM));

    await kill(pid, WASI_SIGUSR1);
    expect([isAlive(pid), isAlive(child)]).toEqual([false, false]);
    expect(await status(pid)).toMatchObject({ signal: WASI_SIGUSR1 });
  });

  test("Interrupt from a terminal should not stop the process alone", async () => {
    await setActions(child, bit(WASI_SIGINT));
    for (const id of [pid, child]) manager.publishEvent(constants.WASI_EXT_EVENT_SIGINT, id);
    expect([isAlive(pid), isAlive(child)]).toEqual([true, true]);
    expect(await takeSignals(child)).toBe(bit(WASI_SIGINT));
  });
});
