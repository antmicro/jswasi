import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import ProcessManager, { FdTable } from "../../src/process-manager";
import syscallCallback from "../../src/syscalls";
import { EventSource } from "../../src/devices";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { fifoMode } from "../../src/filesystem/virtual-filesystem/devices/fifo";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { lowerTime } from "../../src/utils";
import * as constants from "../../src/constants";

const EMPTY_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
const {
  WASI_ESUCCESS, WASI_EINTR, WASI_EINVAL, WASI_ESRCH,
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

describe("Test PID of init", () => {
  test("Init with another PID should have the same rights", async () => {
    manager = new ProcessManager("process.js", tfs, new DriverManager());
    manager.setInitPid(1);
    const init = await spawn(null);
    const parent = await spawn(init);
    const child = await spawn(parent);
    expect([init, parent, child]).toEqual([1, 2, 3]);

    for (const signal of [WASI_SIGTERM, WASI_SIGSTOP]) manager.sendSignal(init, signal);
    expect([isAlive(init), manager.isStopped(init)]).toEqual([true, false]);

    manager.sendSignal(parent, WASI_SIGKILL);
    expect(manager.processInfos[child].parentId).toBe(init);
    expect(globals.window.alive).toBeUndefined();
    await manager.terminateProcess(init, 3);
    expect(globals.window).toMatchObject({ alive: false, exitCode: 3 });
  });
});

describe("Test signals to all processes", () => {
  test("Init and the caller should not get the signal", async () => {
    const child = await spawn(pid);
    const { err } = await syscall(pid, "kill", { processId: -1, signalNumber: WASI_SIGKILL });
    expect(err).toBe(WASI_ESUCCESS);
    expect([INIT, 1, pid, child].map(isAlive)).toEqual([true, false, true, false]);
    expect((await syscall(pid, "kill", { processId: -1, signalNumber: WASI_SIGKILL })).err)
      .toBe(WASI_ESRCH);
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

  test("Pending signal should not stop a read that has data", async () => {
    await setActions(pid, bit(WASI_SIGUSR1));
    const { desc, fd } = await openFifo(pid, "/ready", constants.WASI_EXT_RIGHTS_STDIN);
    const { desc: writer } = await tfs.open(
      "/ready", 0, 0, 0, constants.WASI_EXT_RIGHTS_STDOUT, constants.WASI_EXT_RIGHTS_STDOUT
    );
    await writer.write(Uint8Array.of(1, 2).buffer);
    await kill(pid, WASI_SIGUSR1);
    const { err, out } = await syscall(pid, "fd_read", { fd, len: 8 });
    expect([err, out[0]]).toEqual([WASI_ESUCCESS, 2]);
    expect((await syscall(pid, "fd_read", { fd, len: 8 })).err).toBe(WASI_EINTR);
    expect(desc).toBeDefined();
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

describe("Test stopped processes", () => {
  const { WASI_SIGCONT, WASI_SIGTSTP, WASI_SIGTTIN, WASI_SIGHUP } = constants;
  const { WASI_EXT_WNOHANG, WASI_EXT_WUNTRACED, WASI_EXT_WCONTINUED } = constants;

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const wait = async (id: number, options: number) =>
    Array.from((await syscall(INIT, "waitpid", { pid: id, options })).out);
  const isStopped = (id: number) => manager.isStopped(id);

  // Start a syscall and check later if it has returned
  function start(id: number, name: string, args: any = {}) {
    const call = { done: false, result: undefined as any };
    syscall(id, name, args).then((result) => {
      call.done = true;
      call.result = result;
    });
    return call;
  }

  test("Stopped process should wait in its next syscall", async () => {
    await kill(pid, WASI_SIGSTOP);
    const call = start(pid, "getpid");
    await settle();
    expect(call.done).toBe(false);
    expect(manager.processInfos[pid].signalState[constants.SIGNAL_STATE_STOPPED]).toBe(1);

    await kill(pid, WASI_SIGCONT);
    await settle();
    expect(call.done).toBe(true);
    expect(manager.processInfos[pid].signalState[constants.SIGNAL_STATE_STOPPED]).toBe(0);
  });

  test("Read in progress should start again and not lose data", async () => {
    const { fd, desc } = await openFifo(pid, "/dev/stop", constants.WASI_RIGHTS_ALL);
    const read = start(pid, "fd_read", { fd, len: 4 });
    await settle();
    await kill(pid, WASI_SIGSTOP);
    await desc.write(Uint8Array.of(1, 2).buffer, INIT);
    await settle();
    expect(read.done).toBe(false);

    await kill(pid, WASI_SIGCONT);
    await settle();
    expect(read.result.err).toBe(WASI_ESUCCESS);
    expect(read.result.out[0]).toBe(2);
  });

  test("Caught signals should wait until the process is continued", async () => {
    await setActions(pid, bit(WASI_SIGTERM, WASI_SIGCONT));
    const call = start(pid, "waitpid", { pid: -1, options: 0 });
    await kill(pid, WASI_SIGSTOP);
    await kill(pid, WASI_SIGTERM);
    await settle();
    expect(isAlive(pid)).toBe(true);
    await kill(pid, WASI_SIGCONT);
    expect(await takeSignals(pid)).toBe(bit(WASI_SIGTERM, WASI_SIGCONT));
    expect(call.done).toBe(true);
  });

  test("Stopped process can be killed", async () => {
    await kill(pid, WASI_SIGSTOP);
    await kill(pid, WASI_SIGKILL);
    expect(await status(pid)).toMatchObject({ signal: WASI_SIGKILL });
  });

  test("Process should be able to stop itself", async () => {
    const call = start(pid, "kill", { processId: pid, signalNumber: WASI_SIGSTOP });
    await settle();
    expect(call.done).toBe(false);
    await kill(pid, WASI_SIGCONT);
    await settle();
    expect(call.result.err).toBe(WASI_ESUCCESS);
  });

  test("Parent should be told about stopped and continued children", async () => {
    await setActions(INIT, bit(WASI_SIGCHLD));
    await kill(pid, WASI_SIGSTOP);
    expect(await takeSignals(INIT)).toBe(bit(WASI_SIGCHLD));
    // only if it asks for it, and once
    expect((await wait(pid, WASI_EXT_WNOHANG))[0]).toBe(0);
    expect(await wait(pid, WASI_EXT_WUNTRACED)).toEqual(
      [pid, 0, WASI_SIGSTOP, constants.WASI_EXT_CHILD_STOPPED]
    );
    expect((await wait(pid, WASI_EXT_WUNTRACED | WASI_EXT_WNOHANG))[0]).toBe(0);

    await setActions(INIT, 0);
    const call = start(INIT, "waitpid", { pid, options: WASI_EXT_WCONTINUED });
    await settle();
    expect(call.done).toBe(false);
    await kill(pid, WASI_SIGCONT);
    await settle();
    expect(Array.from(call.result.out)).toEqual(
      [pid, 0, 0, constants.WASI_EXT_CHILD_CONTINUED]
    );
  });

  test("Terminal should stop only processes of shells with job control", async () => {
    manager.setProcessGroup(INIT, pid, 0);
    await kill(pid, WASI_SIGTSTP);
    expect(isStopped(pid)).toBe(false);

    await setActions(INIT, 0, bit(WASI_SIGTSTP));
    const child = await spawn(pid);
    await setActions(child, 0, 0);
    await kill(-pid, WASI_SIGTSTP);
    expect([pid, child].map(isStopped)).toEqual([true, true]);
    await kill(-pid, WASI_SIGCONT);
    expect([pid, child].map(isStopped)).toEqual([false, false]);

    // the shell itself is not in a job
    const other = await spawn(INIT);
    await setActions(other, 0, 0);
    await kill(other, WASI_SIGTSTP);
    expect(isStopped(other)).toBe(false);
  });

  test("Stopped program that replaced a process should be reported", async () => {
    const lock = new Int32Array(new SharedArrayBuffer(4));
    const program = await spawn(pid, lock);
    manager.processInfos[pid].execChild = program;
    await kill(pid, WASI_SIGSTOP);
    expect([pid, program].map(isStopped)).toEqual([false, true]);
    expect(await wait(pid, WASI_EXT_WUNTRACED)).toEqual(
      [pid, 0, WASI_SIGSTOP, constants.WASI_EXT_CHILD_STOPPED]
    );
    await kill(pid, WASI_SIGCONT);
    expect(isStopped(program)).toBe(false);
  });

  test("Stopped children should not outlive their parent", async () => {
    const stopped = await spawn(pid);
    const handler = await spawn(pid);
    const running = await spawn(pid);
    await setActions(handler, bit(WASI_SIGHUP));
    await kill(stopped, WASI_SIGSTOP);
    await kill(handler, WASI_SIGSTOP);
    await kill(pid, WASI_SIGKILL);
    expect([stopped, handler, running].map(isAlive)).toEqual([false, true, true]);
    expect(isStopped(handler)).toBe(false);
  });

  test("Background process should not read from the terminal", async () => {
    const terminal = { foregroundGroup: { pgid: 0, owner: INIT } } as any;
    manager.setProcessGroup(INIT, pid, 0);
    expect(manager.stopBackgroundReader(pid, terminal)).toBe(false);

    await setActions(INIT, 0, bit(WASI_SIGTSTP));
    expect(manager.stopBackgroundReader(pid, terminal)).toBe(true);
    expect(isStopped(pid)).toBe(true);
    await kill(pid, WASI_SIGCONT);
    await setActions(pid, 0, bit(WASI_SIGTTIN));
    expect(manager.stopBackgroundReader(pid, terminal)).toBe(false);
    await setActions(pid, 0, 0);
    terminal.foregroundGroup.pgid = pid;
    expect(manager.stopBackgroundReader(pid, terminal)).toBe(false);
  });

  test("Sleep should not start from the beginning", async () => {
    const subs = [{
      userdata: 1n, eventType: constants.WASI_EVENTTYPE_CLOCK, event: { timeout: 200_000_000n },
    }];
    const begin = performance.now();
    const eventBuf = new SharedArrayBuffer(32);
    const sleep = start(pid, "poll_oneoff", { subs, eventBuf });
    setTimeout(() => kill(pid, WASI_SIGSTOP), 100);
    setTimeout(() => kill(pid, WASI_SIGCONT), 130);
    for (let i = 0; i < 20 && !sleep.done; i++) await settle();
    expect(sleep.result.out[0]).toBe(1);
    expect(performance.now() - begin).toBeGreaterThan(190);
    expect(performance.now() - begin).toBeLessThan(290);
  });
});

describe("Test fork", () => {
  let messages: any[][];
  const fork = async (id: number, arg = 0) => {
    const { err, out } = await syscall(id, "fork", { memory: new ArrayBuffer(8), arg });
    expect(err).toBe(WASI_ESUCCESS);
    return out[0];
  };

  beforeEach(() => {
    messages = [];
    globals.Worker = class {
      postMessage(message: any[]) {
        if (message[0] !== "clock") messages.push(message);
      }
      terminate() {}
    };
    // Workers that were started before
    manager["spareWorkers"].length = 0;
  });

  test("Child should inherit the state of its parent", async () => {
    const parent = manager.processInfos[pid];
    manager.setProcessGroup(INIT, pid, 0);
    await setActions(pid, bit(WASI_SIGUSR1), bit(WASI_SIGINT));
    parent.pendingSignals = bit(WASI_SIGUSR1);
    parent.cwd = "/dev";
    parent.env = { A: "1" };

    const id = await fork(pid, 123);
    const child = manager.processInfos[id];
    expect(child).toMatchObject({
      parentId: pid, tgid: id, pgid: pid, sid: parent.sid, cmd: "/program", cwd: "/dev", args: ["program"],
      caughtSignals: parent.caughtSignals, ignoredSignals: parent.ignoredSignals, pendingSignals: 0,
    });
    expect(messages).toHaveLength(1);
    expect(messages[0][0]).toBe("start_fork");
    expect(messages[0][1]).toBeInstanceOf(WebAssembly.Module);
    expect(messages[0]).toContain(123);

    child.cwd = "/";
    child.env["A"] = "2";
    expect(parent).toMatchObject({ cwd: "/dev", env: { A: "1" } });
  });

  test("Child should have a copy of the descriptor table", async () => {
    const { fd, desc } = await openFifo(pid, "/dev/fifo", constants.WASI_EXT_RIGHTS_STDOUT);
    const { fds } = manager.processInfos[pid];
    fds.duplicateFd(fd, 10);
    fds.getFdEntry(fd).fdFlags |= constants.WASI_EXT_FDFLAG_CLOEXEC;

    const child = manager.processInfos[await fork(pid)].fds;
    expect(child.getDesc(10)).toBe(desc);
    expect(child.getDesc(fd)).toBe(desc);
    expect(child.getFdEntry(fd).fdFlags).toBe(fds.getFdEntry(fd).fdFlags);

    child.freeFd(fd);
    expect(fds.getDesc(fd)).toBe(desc);
    expect(child.addFile(desc)).toBe(fd);
    expect(fds.addFile(desc)).toBe(fd + 1);
  });

  test("Parent should be able to wait for the child", async () => {
    const id = await fork(pid);
    const wait = manager.waitForChild(pid, id, 0);
    await syscallCallback({ data: [id, "proc_exit", 3] } as MessageEvent, manager);
    expect(await wait).toMatchObject({ err: WASI_ESUCCESS, child: { pid: id, exitCode: 3, signal: 0 } });
  });
});

describe("Test sessions", () => {
  test("Session should be inherited and a new one should have a new group", async () => {
    expect((await syscall(pid, "setsid")).err).toBe(WASI_ESUCCESS);
    const child = await spawn(pid);
    expect([pid, child].map((id) => manager.processInfos[id].sid)).toEqual([pid, pid]);
    expect((await syscall(pid, "setsid")).err).toBe(constants.WASI_EPERM);

    const sharedBuffer = new SharedArrayBuffer(8);
    await syscallCallback({ data: [pid, "spawn", {
      sharedBuffer, path: "/program", args: [], env: {}, background: true, redirects: [], session: true,
    }] } as MessageEvent, manager);
    const other = new Int32Array(sharedBuffer)[1];
    expect(manager.processInfos[other]).toMatchObject({ sid: other, pgid: other, parentId: pid });
  });

  test("Shell should not control jobs of other sessions", async () => {
    await setActions(INIT, 0, bit(constants.WASI_SIGTSTP));
    await syscall(pid, "setsid");
    await kill(pid, constants.WASI_SIGTSTP);
    expect(manager.isStopped(pid)).toBe(false);
  });
});

describe("Test accounting", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("Only time between syscalls should count", async () => {
    const process = manager.processInfos[pid];
    await sleep(30);
    const wait = syscall(pid, "take_signals", { wait: true });
    await setActions(INIT, bit(WASI_SIGCHLD));
    const { cpuTime } = process;
    expect(cpuTime).toBeGreaterThan(20);
    expect(process.runningSince).toBeNull();
    await sleep(30);
    process.caughtSignals = bit(WASI_SIGTERM);
    await kill(pid, WASI_SIGTERM);
    await wait;
    expect(process.cpuTime).toBe(cpuTime);
    expect(process.runningSince).not.toBeNull();
  });

  test("Waiting for a lock should not count", async () => {
    const process = manager.processInfos[pid];
    const { cpuTime } = process;
    Atomics.store(process.waitState, constants.WAIT_STATE_SINCE, lowerTime());
    await sleep(40);
    expect(process.isWaiting).toBe(true);
    expect(cpuTime + process.runningTime).toBeLessThan(20);
    Atomics.store(process.waitState, constants.WAIT_STATE_TIME, 40);
    Atomics.store(process.waitState, constants.WAIT_STATE_SINCE, 0);
    await sleep(40);
    await syscall(pid, "getpgid", { pid: 0 });
    expect(process.cpuTime).toBeGreaterThan(30);
    expect(process.cpuTime).toBeLessThan(75);
  });

  test("Waiting for a foreground child should not count", async () => {
    const lock = new Int32Array(new SharedArrayBuffer(4));
    const process = manager.processInfos[pid];
    const child = await spawn(pid, lock);
    await syscall(pid, "getpgid", { pid: 0 }); // stands for spawn
    expect(process.runningSince).toBeNull();
    await sleep(20);
    const before = manager.terminatedCpuTime;
    await kill(child, WASI_SIGKILL);
    expect(process.runningSince).not.toBeNull();
    expect(manager.terminatedCpuTime).toBeGreaterThan(before + 10);
  });
});

describe("Test timers", () => {
  const { WASI_SIGALRM } = constants;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const setTimer = async (value?: number, interval?: number) =>
    Array.from((await syscall(pid, "set_timer", { value, interval }, 8)).out);

  test("Timer should send a signal once", async () => {
    await setActions(pid, bit(WASI_SIGALRM));
    expect(await setTimer(50)).toEqual([0, 0]);
    expect(await takeSignals(pid)).toBe(0);
    await sleep(80);
    expect(await takeSignals(pid)).toBe(bit(WASI_SIGALRM));
    await sleep(80);
    expect(await takeSignals(pid)).toBe(0);
    expect(await setTimer()).toEqual([0, 0]);
  });

  test("Timer should send signals periodically", async () => {
    await setActions(pid, bit(WASI_SIGALRM));
    await setTimer(10, 20);
    for (let i = 0; i < 3; i++)
      expect(await takeSignals(pid, true)).toBe(bit(WASI_SIGALRM));
    expect((await setTimer(0))[1]).toBe(20);
    await sleep(50);
    expect(await takeSignals(pid)).toBe(0);
  });

  test("Setting a timer should replace the previous one", async () => {
    await setActions(pid, bit(WASI_SIGALRM));
    await setTimer(10);
    const [left] = await setTimer(3_000_000_000);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(10);
    await sleep(40);
    expect(await takeSignals(pid)).toBe(0);
    expect((await setTimer(0))[0]).toBeGreaterThan(2_999_000_000);
  });

  test("Signal of a timer should terminate a process without a handler", async () => {
    await setTimer(10);
    expect(await status(pid)).toMatchObject({ signal: WASI_SIGALRM });
  });

  test("Timer should end with the process", async () => {
    await setTimer(10, 10);
    await kill(pid, WASI_SIGKILL);
    await sleep(40);
    expect(await status(pid)).toMatchObject({ signal: WASI_SIGKILL });
  });
});
