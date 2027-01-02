import * as constants from "./constants.js";
import { EventSource, EventSourceDescriptor } from "./devices.js";
import { TopLevelFs } from "./filesystem/top-level-fs";
import { Descriptor, Fdflags } from "./filesystem/filesystem";
import { isWatched, notifyClosed } from "./filesystem/file-events.js";
import { EventType } from "./types.js";
import syscallCallback from "./syscalls.js";
import {
  DriverManager,
  major,
} from "./filesystem/virtual-filesystem/devices/driver-manager.js";
import { Terminal, TerminalDriver } from "./filesystem/virtual-filesystem/terminals/terminal.js";
import { HtermDeviceDriver } from "./filesystem/virtual-filesystem/terminals/hterm-terminal.js";
import { FramebufferDeviceDriver } from "./filesystem/virtual-filesystem/devices/framebuffer.js";
import {
  getWasmImportedMemoryInfo,
  ModuleMemoryInfo,
} from "./memory-import.js";
import {
  getLibraryInfo,
  INTERPRETER,
  Library,
  LIBRARY_PATHS,
} from "./dynamic-linker.js";
import { assembleLazyFunctions } from "./lazy-functions.js";
import { KernelLog, logLevel } from "./kernel-log.js";
import { SharedMemory } from "./shared-memory.js";
import {
  MAX_TIMER_DELAY,
  basename,
  elapsedLowerTime,
  formatKernelLog,
} from "./utils.js";

export const DEFAULT_WORK_DIR = "/home/ant";
export const DEFAULT_ENV = {
  PATH: "/usr/bin:/usr/local/bin",
  PWD: DEFAULT_WORK_DIR,
  OLDPWD: DEFAULT_WORK_DIR,
  TMPDIR: "/tmp",
  TERM: "xterm-256color",
  HOME: DEFAULT_WORK_DIR,
  SHELL: "/usr/bin/wash",
  LANG: "en_US.UTF-8",
  USER: "ant",
  HOSTNAME: "browser",
  PYTHONHOME: "/",
  PS1: "\x1b[1;34m\\u@\\h \x1b[1;33m\\w$\x1b[0m ",
  PS2: "> ",
};

export const WASM_EXECUTABLE_MAGICNUMBER = 0x6D736100; // \0asm

// Number of entries in all tables for each descriptor
const entryCounts = new WeakMap<Descriptor, number>();

export class DescriptorEntry {
  desc: Descriptor;
  fdFlags: Fdflags;

  constructor(desc: Descriptor) {
    if (desc === undefined) {
      throw "DescriptorEntry must not contain undefined descriptor!";
    }
    this.desc = desc;
    this.fdFlags = desc.getFdstat().fs_flags;
    entryCounts.set(desc, (entryCounts.get(desc) ?? 0) + 1);
  }

  async close(): Promise<number> {
    const count = entryCounts.get(this.desc) - 1;
    entryCounts.set(this.desc, count);
    if (count === 0 && isWatched()) notifyClosed(this.desc);
    return await this.desc.close();
  }
}

export class FdTable {
  fdt: Record<number, DescriptorEntry> = {};

  constructor(fds: Record<number, DescriptorEntry>) {
    this.fdt = { ...fds };
  }

  // Descriptors for a new program or, with `isFork`, an exact copy of the table
  public clone(isFork: boolean = false): FdTable {
    var fdTable = new FdTable([]);

    for (let key in this.fdt) {
      if (
        isFork ||
        (this.fdt[key].fdFlags & constants.WASI_EXT_FDFLAG_CLOEXEC) === 0
      ) {
        fdTable.fdt[key] = new DescriptorEntry(this.fdt[key].desc);
        if (isFork) fdTable.fdt[key].fdFlags = this.fdt[key].fdFlags;
        fdTable.fdt[key].desc.duplicateFd();
      }
    }

    return fdTable;
  }

  public addFile(entry: Descriptor): number {
    if (entry === undefined) {
      throw "Entry is undefined";
    }
    let descEntry = new DescriptorEntry(entry);
    // POSIX: the lowest free number
    let fd = 0;
    while (this.fdt[fd] !== undefined) fd++;
    this.fdt[fd] = descEntry;
    return fd;
  }

  public freeFd(fd: number) {
    if (!(fd in this.fdt)) {
      throw "descriptor not present in descriptor table";
    }
    delete this.fdt[fd];
  }

  public replaceFd(fd: number, entry: DescriptorEntry) {
    if (!(fd in this.fdt)) {
      throw "descriptor not present in descriptor table";
    }
    if (entry === undefined) {
      throw "Entry is undefined";
    }
    this.fdt[fd] = entry;
  }

  public getFdEntry(fd: number): DescriptorEntry {
    return this.fdt[fd];
  }

  public getDesc(fd: number): Descriptor {
    return this.fdt[fd] !== undefined ? this.fdt[fd].desc : undefined;
  }

  public setFd(fd: number, entry: DescriptorEntry) {
    // We assume dstFd is closed!
    if (this.fdt[fd] !== undefined) {
      console.log(`setFd: overwrite opened fd = ${fd}`);
    }
    this.fdt[fd] = entry;
  }

  public duplicateFd(srcFd: number, dstFd: number) {
    // We assume dstFd is closed!
    if (this.fdt[dstFd] !== undefined) {
      console.log(`duplicateFd: overwrite opened fd = ${dstFd}`);
    }
    this.fdt[dstFd] = new DescriptorEntry(this.fdt[srcFd].desc);
    this.fdt[dstFd].desc.duplicateFd();
  }

  tearDown() {
    return Promise.all(
      Object.values(this.fdt).map(async (fileDescriptor) => {
        if (fileDescriptor !== undefined) {
          if (fileDescriptor.desc !== undefined) {
            fileDescriptor.close();
          } else {
            console.error("Descriptor entry has undefined descriptor!");
          }
        } else {
          console.error("Descriptor entry is undefined!");
        }
      })
    );
  }
}

// Signals that do nothing by default. The last three stop the process, but only
// if its parent does job control.
const IGNORED_BY_DEFAULT =
  (1 << constants.WASI_SIGCHLD) |
  (1 << constants.WASI_SIGCONT) |
  (1 << constants.WASI_SIGURG) |
  (1 << constants.WASI_SIGWINCH) |
  (1 << constants.WASI_SIGTSTP) |
  (1 << constants.WASI_SIGTTIN) |
  (1 << constants.WASI_SIGTTOU);

const STOP_BY_DEFAULT =
  (1 << constants.WASI_SIGTSTP) |
  (1 << constants.WASI_SIGTTIN) |
  (1 << constants.WASI_SIGTTOU);

type Program = {
  module: WebAssembly.Module;
  memoryInfo: ModuleMemoryInfo;
  libraries?: Library[];
};

const MAX_SHEBANG_LENGTH = 130;
// `fork` and `exec` need two workers for one command
const SPARE_WORKERS = 2;

export type TTY = { maj: number; min: number } | null;

// Final state of a child process
export type ExitedChild = {
  pid: number;
  pgid: number;
  // Value passed to proc_exit or 128 + signal if the process was killed
  exitCode: number;
  // Number of the signal that killed the process or 0 if it exited on its own.
  // Number of the signal that stopped the process if it is stopped.
  signal: number;
  // One of WASI_EXT_CHILD_*, terminated by default
  state?: number;
};

export type WaitResult = { err: number; child?: ExitedChild };

type ChildWaiter = {
  pid: number;
  options: number;
  resolve: (result: WaitResult) => void;
};

export class ProcessInfo {
  public shouldEcho = true;
  // The parent terminated first and init took the process over
  public isOrphan = false;
  // Process group, inherited from the parent
  public pgid: number;
  // Session, inherited from the parent
  public sid: number;
  // Masks of signals, bit n stands for signal n. The process itself has to run
  // the handlers of caught signals, so they are only collected here.
  public caughtSignals = 0;
  public ignoredSignals = 0;
  // Memory shared with the worker, it can check it without a syscall
  // of the process. Threads use the one of their process.
  public signalState = new Int32Array(
    new SharedArrayBuffer(4 * constants.SIGNAL_STATE_SIZE)
  );
  // Memory shared with the worker, each thread has its own
  public waitState = new Int32Array(
    new SharedArrayBuffer(4 * constants.WAIT_STATE_SIZE)
  );
  // Waiting time before `runningSince`
  private previousWaitingTime = 0;
  // The result of runningTime must not decrease
  private lastRunningTime = 0;
  // Foreground child that replaced the process, see `exec` in the spawn syscall
  public execChild: number | null = null;
  // Called when the process is continued, null if it is not stopped
  public continueWaiters: (() => void)[] | null = null;
  public args: string[] = [];
  // Code of the program, it may be an interpreter of `cmd`
  public module: WebAssembly.Module | null = null;
  public memoryInfo: ModuleMemoryInfo | null = null;
  // Shared libraries and the program, then `module` is the dynamic linker
  public libraries: Library[] | undefined = undefined;
  // Time that the process spent outside of syscalls and locks, in milliseconds
  public cpuTime = 0;
  // Beginning of the time that is not in cpuTime yet, null in a syscall
  public runningSince: number | null = null;
  // Sends SIGALRM. `end` is a point in time and `interval` is a duration, both
  // in milliseconds.
  public timer: {
    end: number;
    interval: number;
    timeout: ReturnType<typeof setTimeout>;
  } | null = null;
  // The syscall in progress was withdrawn only because the process was stopped
  public shouldRestart = false;
  // Stopping or continuing that the parent has not been told about yet
  public stateChange: { state: number; signal: number } | null = null;
  // Stops the syscall that the process is waiting for
  public interrupt: (() => void) | null = null;
  public terminationNotifier: EventSource | null = null;
  // Memory with the result of the last syscall
  public syscallBuffer: SharedArrayBuffer | undefined = undefined;
  public timestamp: number;
  children: number[];
  // Background children that terminated, but nobody waited for them yet
  public exitedChildren: ExitedChild[] = [];
  public childWaiters: ChildWaiter[] = [];

  constructor(
    public id: number,
    public tgid: number,
    public cmd: string,
    public worker: Worker,
    public fds: FdTable,
    public parentId: number | null,
    public parentLock: Int32Array | null,
    public callback: (
      event: MessageEvent,
      processManager: ProcessManager
    ) => Promise<void>,
    public env: Record<string, string>,
    public cwd: string,
    public isJob: boolean,
    public tty: TTY,
    public isForeground: boolean,
  ) {
    this.timestamp = new Date().getTime();
    this.children = [];
    this.pgid = id;
    this.sid = id;
  }

  // Wake the worker up first, see `stopIfTerminated` in process.ts. A thread that
  // ends has nothing to wait for.
  stopWorker() {
    if (this.id === this.tgid) {
      Atomics.store(this.signalState, constants.PROCESS_STATE_TERMINATED, 1);
      Atomics.store(this.signalState, constants.SIGNAL_STATE_STOPPED, 0);
      Atomics.notify(this.signalState, constants.SIGNAL_STATE_STOPPED);
    }
    if (
      this.syscallBuffer !== undefined &&
      Atomics.load(this.signalState, constants.PROCESS_STATE_TERMINATED) !== 0
    ) {
      const lock = new Int32Array(this.syscallBuffer, 0, 1);
      Atomics.store(lock, 0, constants.WASI_EINTR);
      Atomics.notify(lock, 0);
    }
    this.worker.terminate();
  }

  // The kernel does not reply to a syscall before it is done, so the process
  // runs only between them
  enterSyscall() {
    if (this.runningSince === null) return;
    this.cpuTime += this.runningTime;
    this.previousWaitingTime = this.waitingTime;
    this.lastRunningTime = 0;
    this.runningSince = null;
  }

  leaveSyscall() {
    this.runningSince = performance.now();
  }

  // In a syscall or for a lock
  get isWaiting(): boolean {
    return (
      this.runningSince === null ||
      Atomics.load(this.waitState, constants.WAIT_STATE_SINCE) !== 0
    );
  }

  private get waitingTime(): number {
    const time = Atomics.load(this.waitState, constants.WAIT_STATE_TIME);
    const since = Atomics.load(this.waitState, constants.WAIT_STATE_SINCE);
    return since === 0 ? time : time + elapsedLowerTime(since);
  }

  // Time that is not in cpuTime yet
  get runningTime(): number {
    if (this.runningSince === null) return 0;
    const waited = this.waitingTime - this.previousWaitingTime;
    const time = performance.now() - this.runningSince - waited;
    return (this.lastRunningTime = Math.max(this.lastRunningTime, time));
  }

  get pendingSignals(): number {
    return Atomics.load(this.signalState, constants.SIGNAL_STATE_PENDING);
  }

  set pendingSignals(mask: number) {
    Atomics.store(this.signalState, constants.SIGNAL_STATE_PENDING, mask);
  }
}

// Total memory for browsers that do not provide it: the most that one program
// can use
const DEFAULT_TOTAL_MEMORY = 2 ** 32;

export default class ProcessManager {
  public readonly sharedMemory = new SharedMemory();
  public readonly log = new KernelLog();

  public nextProcessId = 0;
  // The process that can't be killed by accident and takes over orphans
  public initPid = 0;
  // CPU time of the processes that do not exist anymore
  public terminatedCpuTime = 0;
  // Average number of running processes in the last 1, 5 and 15 minutes
  public loadAverage = [0, 0, 0];
  // Programs by the path of their file, symbolic links are resolved
  private programs: Record<
    string,
    { size: bigint; mtim: bigint; program: Promise<Program> }
  > = {};
  // For threads of programs with shared libraries, see lazy-functions.ts
  private lazyFunctions: Promise<WebAssembly.Module> | undefined;
  // Workers that have already loaded the script and wait for a process
  private spareWorkers: Worker[] = [];

  constructor(
    private readonly scriptName: string,
    public readonly filesystem: TopLevelFs,
    public driverManager: DriverManager,
    public processInfos: Record<number, ProcessInfo> = {}
  ) {}

  // Memory in bytes. Only Chromium-based browsers have performance.memory, in
  // other ones the used memory is the memory of processes and of files.
  getMemory(): { total: number; used: number } {
    const memory = (performance as any).memory;
    if (memory !== undefined)
      return { total: memory.jsHeapSizeLimit, used: memory.usedJSHeapSize };

    let used = 0;
    for (const info of Object.values(this.processInfos))
      // Threads share the memory, and exec releases it
      if (info.id === info.tgid && info.execChild === null)
        used +=
          Atomics.load(info.signalState, constants.PROCESS_STATE_MEMORY) *
          constants.WASM_PAGE_SIZE;
    for (const fs of Object.values(this.filesystem.getMounts()))
      used += fs.getUsedMemory?.() ?? 0;
    return { total: Math.max(DEFAULT_TOTAL_MEMORY, used), used };
  }

  getCpus(): number {
    return globalThis.navigator?.hardwareConcurrency ?? 1;
  }

  // This method wraps syscallCallback with HtermDeviceDriver.wrapCallback method that
  // prints the error message to all terminals upon catching a exception so that user knows
  // what caused the kernel panic
  private async syscallCallback(
    event: MessageEvent,
    processManager: ProcessManager
  ): Promise<void> {
    if (this.driverManager !== undefined) {
      const driver = this.driverManager.getDriver(major.MAJ_HTERM);
      if (driver !== undefined) {
        (driver as HtermDeviceDriver).wrapCallback(async () => {
          await syscallCallback(event, processManager);
        });
        return;
      }
    }
    syscallCallback;
  }

  // Starting a worker takes longer than everything else that is needed to start
  // a process, so some of them are always ready
  private takeWorker(): Worker {
    while (this.spareWorkers.length <= SPARE_WORKERS) {
      const worker = new Worker(this.scriptName, { type: "module" });
      worker.postMessage(["clock", performance.timeOrigin]);
      this.spareWorkers.push(worker);
    }
    return this.spareWorkers.shift();
  }

  // Get the compiled program or the interpreter of a script. A program is
  // compiled again only if its file has changed.
  private async loadProgram(
    path: string,
    isInterpreter: boolean = false,
    isLibrary: boolean = false
  ): Promise<{
    err: number;
    program?: Program;
    script?: { interpreter: string; arg: string };
  }> {
    const { err, desc } = await this.filesystem.open(
      path,
      constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW
    );
    if (err !== constants.WASI_ESUCCESS) {
      if (!isLibrary)
        console.error(`No such ${isInterpreter ? "shell" : "binary"}: ${path}`);
      return { err };
    }

    try {
      const { filestat } = await desc.getFilestat();
      const cached = this.programs[desc.getPath()];
      if (
        cached !== undefined &&
        cached.size === filestat?.size &&
        cached.mtim === filestat?.mtim
      )
        return { err, program: await cached.program };

      const { err: readErr, buffer } = await desc.pread(MAX_SHEBANG_LENGTH, 0n);
      if (readErr !== constants.WASI_ESUCCESS) {
        console.error(`Failed to read the magic number from a file: ${readErr}`);
        return { err: readErr };
      }

      const header = new Uint8Array(buffer);
      if (header[0] === 0x23 && header[1] === 0x21 && !isInterpreter) {
        const text = new TextDecoder("UTF-8").decode(header.subarray(2));
        if (!/[ \n]/.test(text)) return { err: constants.WASI_ENOEXEC };
        const [, interpreter, arg] = text.split("\n")[0].trim().match(/^(\S*) ?(.*)$/);
        if (interpreter === "") return { err: constants.WASI_ENOEXEC };

        const result = await this.loadProgram(interpreter, true);
        return { ...result, script: { interpreter, arg } };
      }
      if (
        header.length < 4 ||
        new DataView(buffer).getUint32(0, true) !== WASM_EXECUTABLE_MAGICNUMBER
      )
        return { err: constants.WASI_ENOEXEC };

      const program = desc.arrayBuffer().then(async ({ buffer: code }) => ({
        module: await WebAssembly.compile(code),
        memoryInfo: getWasmImportedMemoryInfo(code),
      }));
      if (filestat !== undefined) {
        const { size, mtim } = filestat;
        this.programs[desc.getPath()] = { size, mtim, program };
        program.catch(() => delete this.programs[desc.getPath()]);
      }
      return { err, program: await program };
    } finally {
      await desc.close();
    }
  }

  // Replace a program that needs shared libraries with the dynamic linker
  private async linkProgram(
    program: Program,
    path: string,
    env: Record<string, string>
  ): Promise<{ err: number; program?: Program }> {
    if (getLibraryInfo(program.module) === undefined)
      return { err: constants.WASI_ESUCCESS, program };

    const fail = (name: string, err: number) => {
      this.log.add(
        formatKernelLog(`${path}: can not load shared library ${name}`),
        logLevel.ERROR
      );
      return { err };
    };
    const interpreter = await this.loadProgram(INTERPRETER, true, true);
    if (interpreter.program === undefined)
      return fail(INTERPRETER, interpreter.err);

    this.lazyFunctions ??= WebAssembly.compile(assembleLazyFunctions());
    const paths = (env["LD_LIBRARY_PATH"] ?? "").split(":").filter(Boolean);
    const names = new Set<string>();
    const libraries: Library[] = [];
    // Libraries come after the ones that they need
    const add = async (name: string, module: WebAssembly.Module): Promise<string | undefined> => {
      names.add(name);
      for (const needed of getLibraryInfo(module).needed) {
        if (names.has(needed)) continue;
        let found: Program | undefined;
        for (const directory of [...paths, ...LIBRARY_PATHS]) {
          const result = await this.loadProgram(`${directory}/${needed}`, true, true);
          found = result.program;
          if (found !== undefined) break;
        }
        if (found === undefined || getLibraryInfo(found.module) === undefined)
          return needed;
        const missing = await add(needed, found.module);
        if (missing !== undefined) return missing;
      }
      libraries.push({ name, module });
      return undefined;
    };
    const missing = await add(basename(path), program.module);
    if (missing !== undefined) return fail(missing, constants.WASI_ENOENT);

    return {
      err: constants.WASI_ESUCCESS,
      program: { ...interpreter.program, libraries },
    };
  }

  async spawnProcess(
    parentId: number | null,
    parentLock: Int32Array | null,
    command: string,
    fds: FdTable,
    args: string[],
    env: Record<string, string>,
    isJob: boolean,
    workingDir: string,
    tty: TTY = null,
    isForeground: boolean = false,
  ): Promise<number> {
    const id = this.nextProcessId;
    const tgid = id;
    this.nextProcessId += 1;
    const worker = this.takeWorker();

    if (tty === null) {
      if (this.processInfos[parentId] != undefined)
        tty = this.processInfos[parentId].tty;
        isForeground = true;
    }

    if (parentId !== null) {
      this.processInfos[parentId].children.push(id);

      if (parentLock !== null) this.processInfos[parentId].isForeground = false;
    }

    this.processInfos[id] = new ProcessInfo(
      id,
      tgid,
      command,
      worker,
      fds,
      parentId,
      parentLock,
      this.syscallCallback,
      env,
      workingDir,
      isJob,
      tty,
      isForeground,
    );
    if (parentId !== null) {
      const parent = this.processInfos[parentId];
      this.processInfos[id].pgid = parent.pgid;
      this.processInfos[id].sid = parent.sid;
      this.processInfos[id].ignoredSignals = parent.ignoredSignals;
    }

    worker.onmessage = (event) => this.syscallCallback(event, this);

    if (isForeground && tty !== null) {
      const __driver = this.driverManager.getDriver(tty.maj);
      const term = (__driver as TerminalDriver).terminals[tty.min];
      if (term != null) term.foregroundPid = id;
    }

    let program: Program;
    try {
      const result = await this.loadProgram(command);
      if (result.err !== constants.WASI_ESUCCESS) {
        await this.terminateProcess(id, result.err);
        return result.err;
      }
      ({ program } = result);

      if (result.script !== undefined) {
        const { interpreter, arg } = result.script;
        args[0] = command;
        if (arg !== "") args.unshift(arg);
        args.unshift(basename(interpreter));
        command = interpreter;
      }

      const linked = await this.linkProgram(program, command, env);
      if (linked.err !== constants.WASI_ESUCCESS) {
        await this.terminateProcess(id, linked.err);
        return linked.err;
      }
      ({ program } = linked);
    } catch (_) {
      await this.terminateProcess(id, constants.WASI_ENOEXEC);
      throw Error("invalid binary");
    }

    if (
      !isJob &&
      parentId != null &&
      this.processInfos[parentId].terminationNotifier !== null &&
      this.processInfos[parentId].terminationNotifier.obtainEvents(
        constants.WASI_EXT_EVENT_SIGINT
      ) != constants.WASI_EXT_EVENT_NONE
    ) {
      this.terminateProcess(id, constants.EXIT_INTERRUPTED);
    } else {
      this.processInfos[id].args = args;
      this.processInfos[id].module = program.module;
      this.processInfos[id].memoryInfo = program.memoryInfo;
      this.processInfos[id].libraries = program.libraries;
      this.processInfos[id].leaveSyscall();
      // TODO: pass module through SharedArrayBuffer to save on copying time (it seems to be a big bottleneck)
      this.processInfos[id].worker.postMessage([
        "start",
        program.module,
        id,
        args,
        env,
        program.memoryInfo,
        this.processInfos[id].signalState,
        this.framebufferMemory,
        this.sharedMemory.buffer,
        this.processInfos[id].waitState,
        program.libraries,
      ]);
    }

    return id;
  }

  // Undefined if the page does not provide a canvas
  private get framebufferMemory(): SharedArrayBuffer | undefined {
    const driver = this.driverManager.getDriver(major.MAJ_FRAMEBUFFER);
    return (driver as FramebufferDeviceDriver)?.framebuffer?.buffer;
  }

  // Start a background copy of the process. `memory` is a copy of its memory,
  // and `arg` is passed to the function that the child starts in.
  forkProcess(parentId: number, memory: ArrayBuffer, arg: number): number {
    const id = this.nextProcessId++;
    const parent = this.processInfos[parentId];
    const worker = this.takeWorker();
    const child = new ProcessInfo(
      id,
      id,
      parent.cmd,
      worker,
      parent.fds.clone(true),
      parentId,
      null,
      this.syscallCallback,
      { ...parent.env },
      parent.cwd,
      parent.isJob,
      parent.tty,
      false,
    );

    child.pgid = parent.pgid;
    child.sid = parent.sid;
    child.caughtSignals = parent.caughtSignals;
    child.ignoredSignals = parent.ignoredSignals;
    child.args = parent.args;
    child.module = parent.module;
    child.libraries = parent.libraries;
    for (const field of [
      constants.FRAMEBUFFER_MAPPING_ADDRESS,
      constants.FRAMEBUFFER_MAPPING_LENGTH,
    ])
      child.signalState[field] = Atomics.load(parent.signalState, field);
    child.memoryInfo = parent.memoryInfo;
    this.processInfos[id] = child;
    parent.children.push(id);
    this.sharedMemory.inherit(parentId, id);

    worker.onmessage = (event) => this.syscallCallback(event, this);
    child.leaveSyscall();
    worker.postMessage(
      [
        "start_fork",
        child.module,
        id,
        child.args,
        child.env,
        child.memoryInfo,
        child.signalState,
        this.framebufferMemory,
        memory,
        arg,
        this.sharedMemory.buffer,
        this.sharedMemory.attachmentsOf(id),
        child.waitState,
        child.libraries,
      ],
      [memory]
    );

    return id;
  }

  async spawnThread(
    processId: number,
    processMemory: WebAssembly.Memory,
    startArgsPtr: number,
  ): Promise<number> {
    const lazyFunctions = await this.lazyFunctions;
    // A thread can start other threads, all of them belong to the process
    const process = this.processInfos[this.processInfos[processId]?.tgid];

    if (process === undefined) {
      return -constants.WASI_ENOENT;
    }

    const id = this.nextProcessId++;
    const worker = this.takeWorker();

    this.processInfos[id] = new ProcessInfo(
      id,
      process.id,
      process.cmd,
      worker,
      process.fds,
      process.id,
      null,
      this.syscallCallback,
      process.env,
      process.cwd,
      false,
      null,
      false,
    );

    this.processInfos[id].pgid = process.pgid;
    this.processInfos[id].sid = process.sid;
    this.processInfos[id].signalState = process.signalState;

    process["children"].push(id);

    worker.onmessage = (event) => this.syscallCallback(event, this);
    const module = process.module;

    this.processInfos[id].args = process.args;
    this.processInfos[id].module = module;
    this.processInfos[id].leaveSyscall();
    this.processInfos[id].worker.postMessage([
      "start_thread",
      module,
      id,
      processMemory,
      startArgsPtr,
      process.env,
      process.memoryInfo,
      process.signalState,
      this.framebufferMemory,
      this.sharedMemory.buffer,
      this.processInfos[id].waitState,
      process.libraries,
      process.libraries && lazyFunctions,
    ]);

    return id;
  }

  getTerminal(tty: TTY): Terminal | undefined {
    if (tty === null) return undefined;
    const driver = this.driverManager.getDriver(tty.maj) as TerminalDriver;
    return driver?.terminals[tty.min];
  }

  // Processes that get the signals generated by the terminal. This is the
  // foreground process group if any process has set it and a single foreground
  // process otherwise.
  foregroundProcesses(terminal: Terminal): number[] {
    if (terminal.foregroundGroup === null)
      return terminal.foregroundPid != null ? [terminal.foregroundPid] : [];

    return this.processesInGroup(terminal.foregroundGroup.pgid);
  }

  // The other threads continue. The main thread ends together with the process.
  terminateThread(id: number) {
    const thread = this.processInfos[id];
    if (thread === undefined) return;
    const process = this.processInfos[thread.tgid];

    thread.stopWorker();
    thread.enterSyscall();
    if (process !== undefined) {
      process.cpuTime += thread.cpuTime;
      process.children = process.children.filter((child) => child !== id);
    } else this.terminatedCpuTime += thread.cpuTime;
    delete this.processInfos[id];
  }

  private threadsOf(process: ProcessInfo): ProcessInfo[] {
    return process.children
      .map((id) => this.processInfos[id])
      .filter((child) => child !== undefined && child.tgid === process.id);
  }

  // Interrupt a thread that waits in the kernel, it can handle signals of the
  // process
  private interruptThread(process: ProcessInfo) {
    [process, ...this.threadsOf(process)]
      .find(({ interrupt }) => interrupt !== null)
      ?.interrupt();
  }

  terminateThreads(process: ProcessInfo) {
    this.threadsOf(process).forEach(({ id }) => this.terminateThread(id));
  }

  processesInGroup(pgid: number): number[] {
    return Object.values(this.processInfos)
      .filter((process) => process.pgid === pgid && process.id === process.tgid)
      .map((process) => process.id);
  }

  // Has to be called before the first process starts
  setInitPid(pid: number) {
    this.initPid = pid;
    this.nextProcessId = pid;
  }

  // All processes except init and the given one
  otherProcesses(pid: number): number[] {
    return Object.values(this.processInfos)
      .filter(({ id, tgid }) => id === tgid && id !== this.initPid && id !== pid)
      .map(({ id }) => id);
  }

  // `pid` equal to 0 is the calling process, `pgid` equal to 0 makes the
  // process a leader of a new group
  setProcessGroup(callerId: number, pid: number, pgid: number): number {
    const id = pid === 0 ? callerId : pid;
    const process = this.processInfos[id];

    if (process === undefined || (id !== callerId && process.parentId !== callerId))
      return constants.WASI_ESRCH;
    if (pgid < 0) return constants.WASI_EINVAL;

    process.pgid = pgid === 0 ? id : pgid;
    return constants.WASI_ESUCCESS;
  }

  // Make the process a leader of a new session and process group. Unlike in
  // POSIX, it keeps the terminal of its parent.
  createSession(pid: number): number {
    const process = this.processInfos[pid];
    if (process.pgid === pid && process.parentId !== null)
      return constants.WASI_EPERM;

    process.pgid = pid;
    process.sid = pid;
    process.tty = null;
    return constants.WASI_ESUCCESS;
  }

  // Only a session leader without a terminal can get one. The leader can be a
  // program that replaced the process that called setsid(), see `execChild`.
  setControllingTerminal(
    pid: number,
    terminal: Terminal,
    keepForeground: boolean = false
  ): number {
    const process = this.processInfos[this.processInfos[pid].tgid];
    const current = this.getTerminal(process.tty);
    if (current === terminal) return constants.WASI_ESUCCESS;
    if (this.visibleProcess(process).id !== process.sid || current !== undefined)
      return constants.WASI_EPERM;

    for (const other of Object.values(this.processInfos))
      if (other.sid === process.sid) other.tty = terminal.tty;
    if (!keepForeground)
      terminal.foregroundGroup = { pgid: process.pgid, owner: process.id };
    return constants.WASI_ESUCCESS;
  }

  dropControllingTerminal(pid: number, terminal: Terminal): number {
    const process = this.processInfos[this.processInfos[pid].tgid];
    if (this.getTerminal(process.tty) !== terminal) return constants.WASI_ENOTTY;
    process.tty = null;
    return constants.WASI_ESUCCESS;
  }

  // Send a signal to a process, returns an error code
  sendSignal(pid: number, signal: number): number {
    const process = this.processInfos[pid];

    if (process === undefined) return constants.WASI_ESRCH;
    if (signal < 0 || signal > constants.WASI_SIGNAL_MAX)
      return constants.WASI_EINVAL;
    if (signal === 0) return constants.WASI_ESUCCESS;
    if (process.execChild !== null)
      return this.sendSignal(process.execChild, signal);

    const bit = 1 << signal;

    if (signal !== constants.WASI_SIGKILL) {
      if (signal === constants.WASI_SIGSTOP) {
        if (pid !== this.initPid) this.stopProcess(process, signal);
        return constants.WASI_ESUCCESS;
      }
      // It is continued even if it ignores the signal
      if (signal === constants.WASI_SIGCONT) this.continueProcess(process);

      if ((process.ignoredSignals & bit) !== 0) return constants.WASI_ESUCCESS;

      if ((process.caughtSignals & bit) !== 0) {
        process.pendingSignals |= bit;
        this.interruptThread(process);
        return constants.WASI_ESUCCESS;
      }

      if (
        signal === constants.WASI_SIGINT &&
        process.terminationNotifier !== null
      ) {
        this.publishEvent(constants.WASI_EXT_EVENT_SIGINT, pid);
        return constants.WASI_ESUCCESS;
      }

      if (
        (STOP_BY_DEFAULT & bit) !== 0 &&
        pid !== this.initPid &&
        this.hasJobControl(process.pgid)
      ) {
        this.stopProcess(process, signal);
        return constants.WASI_ESUCCESS;
      }

      // Like in Linux, init gets only signals that it has a handler for
      if ((IGNORED_BY_DEFAULT & bit) !== 0 || pid === this.initPid)
        return constants.WASI_ESUCCESS;
    }

    // When a command terminates on a fatal signal whose number is N, Bash uses
    // the value 128+N as the exit status.
    this.terminateProcess(pid, 128 + signal, signal);
    return constants.WASI_ESUCCESS;
  }

  // The process that the parent knows, see `execChild`
  private visibleProcess(process: ProcessInfo): ProcessInfo {
    for (;;) {
      const parent = this.processInfos[process.parentId];
      if (parent === undefined || parent.execChild !== process.id) return process;
      process = parent;
    }
  }

  // Check if there is a shell that can continue the process group. It is
  // a parent of a process from the group that is not in the group itself, but
  // in the same session, and that does not get stopped by the terminal. Without it, a stopped process
  // would hang forever.
  private hasJobControl(pgid: number): boolean {
    return this.processesInGroup(pgid).some((id) => {
      const process = this.visibleProcess(this.processInfos[id]);
      const parent = this.processInfos[process.parentId];
      return (
        parent !== undefined &&
        !process.isOrphan &&
        parent.pgid !== pgid &&
        parent.sid === process.sid &&
        ((parent.caughtSignals | parent.ignoredSignals) &
          (1 << constants.WASI_SIGTSTP)) !==
          0
      );
    });
  }

  // The kernel does not reply to syscalls of a stopped process. It may still
  // compute until the next syscall.
  private stopProcess(process: ProcessInfo, signal: number) {
    if (process.continueWaiters !== null) return;

    process.continueWaiters = [];
    Atomics.store(process.signalState, constants.SIGNAL_STATE_STOPPED, 1);
    // Withdraw the syscall that is in progress so that, for instance, a stopped
    // process does not take the input from the terminal
    for (const thread of [process, ...this.threadsOf(process)]) {
      thread.shouldRestart = true;
      thread.interrupt?.();
    }
    this.reportStateChange(process, constants.WASI_EXT_CHILD_STOPPED, signal);
  }

  private continueProcess(process: ProcessInfo) {
    if (process.continueWaiters === null) return;

    const waiters = process.continueWaiters;
    process.continueWaiters = null;
    Atomics.store(process.signalState, constants.SIGNAL_STATE_STOPPED, 0);
    Atomics.notify(process.signalState, constants.SIGNAL_STATE_STOPPED);
    this.reportStateChange(process, constants.WASI_EXT_CHILD_CONTINUED, 0);
    waiters.forEach((resolve) => resolve());
  }

  // Has to be called every `interval` milliseconds
  updateLoadAverage(interval: number) {
    const running = Object.values(this.processInfos).filter(
      ({ runningSince }) => runningSince !== null
    ).length;
    this.loadAverage = [1, 5, 15].map((minutes, i) => {
      const decay = Math.exp(-interval / (minutes * 60_000));
      return this.loadAverage[i] * decay + running * (1 - decay);
    });
  }

  // The program may have replaced the process, see `execChild`
  private hasStoppedProgram(process: ProcessInfo): boolean {
    while (process.execChild !== null)
      process = this.processInfos[process.execChild];
    return process.continueWaiters !== null;
  }

  // Check if the process waits for a program that it runs in the foreground
  hasForegroundChild(process: ProcessInfo): boolean {
    return process.children.some(
      (id) => (this.processInfos[id]?.parentLock ?? null) !== null
    );
  }

  isStopped(pid: number): boolean {
    const process = this.processInfos[this.processInfos[pid]?.tgid];
    return process !== undefined && process.continueWaiters !== null;
  }

  // Wait as long as the process is stopped. It never resolves if the process
  // is terminated in the meantime.
  async whenContinued(pid: number): Promise<void> {
    while (this.isStopped(pid))
      await new Promise<void>((resolve) => {
        this.processInfos[this.processInfos[pid].tgid].continueWaiters.push(resolve);
      });
  }

  private reportStateChange(process: ProcessInfo, state: number, signal: number) {
    const child = this.visibleProcess(process);
    const parent = this.processInfos[child.parentId];
    if (parent === undefined || child.isOrphan) return;

    child.stateChange = { state, signal };
    const index = parent.childWaiters.findIndex(
      ({ pid, options }) =>
        this.takeStateChange(parent, pid, options, true) !== undefined
    );
    if (index !== -1) {
      const [{ pid, options, resolve }] = parent.childWaiters.splice(index, 1);
      resolve({
        err: constants.WASI_ESUCCESS,
        child: this.takeStateChange(parent, pid, options),
      });
    }
    this.sendSignal(parent.id, constants.WASI_SIGCHLD);
  }

  // Get a child that was stopped or continued and that the parent asks for
  private takeStateChange(
    parent: ProcessInfo,
    selector: number,
    options: number,
    peek: boolean = false
  ): ExitedChild | undefined {
    for (const id of parent.children) {
      const process = this.processInfos[id];
      const change = process?.stateChange;
      if (!change || process.parentLock !== null) continue;

      const option =
        change.state === constants.WASI_EXT_CHILD_STOPPED
          ? constants.WASI_EXT_WUNTRACED
          : constants.WASI_EXT_WCONTINUED;
      const child = { pid: id, pgid: process.pgid, exitCode: 0, ...change };
      if ((options & option) === 0 || !this.isSelected(parent, selector, child))
        continue;

      if (!peek) process.stateChange = null;
      return child;
    }
    return undefined;
  }

  // Stop the group of a process that reads from the terminal in the background.
  // Returns true if the read has to be interrupted.
  stopBackgroundReader(pid: number, terminal: Terminal): boolean {
    const process = this.processInfos[this.processInfos[pid].tgid];
    if (
      terminal.foregroundGroup === null ||
      terminal.foregroundGroup.pgid === process.pgid ||
      (process.ignoredSignals & (1 << constants.WASI_SIGTTIN)) !== 0 ||
      !this.hasJobControl(process.pgid)
    )
      return false;

    for (const id of this.processesInGroup(process.pgid))
      this.sendSignal(id, constants.WASI_SIGTTIN);
    return this.isStopped(pid) || process.pendingSignals !== 0;
  }

  // Wait for a blocking operation that a signal can interrupt. `interrupt`
  // should make it return EINTR as soon as possible. If the process was only
  // stopped and continued, the operation starts again.
  async interruptible<T extends { err: number }>(
    pid: number,
    operation: () => Promise<T>,
    interrupt: () => void
  ): Promise<T> {
    const process = this.processInfos[pid];
    for (;;) {
      process.shouldRestart = false;
      const promise = operation();
      process.interrupt = interrupt;
      // The signal came earlier, so this is only for operations that wait
      if (process.pendingSignals !== 0) interrupt();
      let result: T;
      try {
        result = await promise;
      } finally {
        process.interrupt = null;
      }

      await this.whenContinued(pid);
      if (
        result.err !== constants.WASI_EINTR ||
        !process.shouldRestart ||
        process.pendingSignals !== 0
      )
        return result;
    }
  }

  // Send SIGALRM after `value` milliseconds and then every `interval`
  // milliseconds if it is not 0. `value` equal to 0 disarms the timer.
  setTimer(pid: number, value: number, interval: number) {
    const process = this.processInfos[pid];
    clearTimeout(process.timer?.timeout);
    process.timer = null;
    if (value <= 0) return;

    this.armTimer(process, performance.now() + value, interval);
  }

  // Time left to the next signal, 0 if the timer is not armed
  getTimer(pid: number): { value: number; interval: number } {
    const { timer } = this.processInfos[pid];
    if (timer === null) return { value: 0, interval: 0 };
    return {
      value: Math.max(1, Math.ceil(timer.end - performance.now())),
      interval: timer.interval,
    };
  }

  private armTimer(process: ProcessInfo, end: number, interval: number) {
    const left = Math.max(0, Math.ceil(end - performance.now()));
    const timeout = setTimeout(() => {
      // setTimeout has a limit, a long timer needs a few of them
      if (left > MAX_TIMER_DELAY) {
        this.armTimer(process, end, interval);
        return;
      }

      process.timer = null;
      // Skip the periods that have passed, the signal can be pending only once
      if (interval > 0)
        this.armTimer(process, Math.max(end + interval, performance.now()), interval);
      this.sendSignal(process.id, constants.WASI_SIGALRM);
    }, Math.min(left, MAX_TIMER_DELAY));
    process.timer = { end, interval, timeout };
  }

  // Return pending signals and forget them. If there are none and `wait` is
  // set, wait for any.
  async takeSignals(pid: number, wait: boolean): Promise<number> {
    const process = this.processInfos[pid];

    while (process.pendingSignals === 0 && wait) {
      await new Promise<void>((resolve) => {
        process.interrupt = resolve;
      });
      process.interrupt = null;
      await this.whenContinued(pid);
    }

    const pending = process.pendingSignals;
    process.pendingSignals = 0;
    return pending;
  }

  // Stop all waits for children of the process
  interruptWaits(parentId: number) {
    const parent = this.processInfos[parentId];
    const waiters = parent.childWaiters;
    parent.childWaiters = [];
    waiters.forEach(({ resolve }) => resolve({ err: constants.WASI_EINTR }));
  }

  // Wait for a background child of `parentId` to terminate and forget it.
  // `pid` is the ID of the child, -1 for any child, 0 for any child in the
  // process group of the parent or -pgid for any child in the given group.
  // Foreground children are not reported here, the spawn syscall itself waits
  // for them. Stopped and continued children are reported once, if `options`
  // ask for them.
  waitForChild(
    parentId: number,
    pid: number,
    options: number
  ): Promise<WaitResult> {
    const parent = this.processInfos[parentId];

    const index = parent.exitedChildren.findIndex((child) =>
      this.isSelected(parent, pid, child)
    );
    if (index !== -1) {
      const [child] = parent.exitedChildren.splice(index, 1);
      return Promise.resolve({ err: constants.WASI_ESUCCESS, child });
    }

    const changed = this.takeStateChange(parent, pid, options);
    if (changed !== undefined)
      return Promise.resolve({ err: constants.WASI_ESUCCESS, child: changed });

    if (!this.canWaitFor(parent, pid))
      return Promise.resolve({ err: constants.WASI_ECHILD });

    if ((options & constants.WASI_EXT_WNOHANG) !== 0)
      return Promise.resolve({ err: constants.WASI_ESUCCESS });

    return new Promise((resolve) => {
      parent.childWaiters.push({ pid, options, resolve });
    });
  }

  private isSelected(
    parent: ProcessInfo,
    selector: number,
    child: { pid: number; pgid: number }
  ): boolean {
    if (selector === -1) return true;
    if (selector > 0) return child.pid === selector;
    return child.pgid === (selector === 0 ? parent.pgid : -selector);
  }

  // Check if there is a running child that matches the selector
  private canWaitFor(parent: ProcessInfo, selector: number): boolean {
    return parent.children.some((id) => {
      const process = this.processInfos[id];
      return (
        process !== undefined &&
        process.id === process.tgid && // not a thread
        process.parentLock === null && // not a foreground process
        !process.isOrphan &&
        this.isSelected(parent, selector, { pid: id, pgid: process.pgid })
      );
    });
  }

  private reportExitedChild(parent: ProcessInfo, child: ExitedChild) {
    const index = parent.childWaiters.findIndex((waiter) =>
      this.isSelected(parent, waiter.pid, child)
    );
    if (index === -1) {
      parent.exitedChildren.push(child);
      return;
    }

    const [waiter] = parent.childWaiters.splice(index, 1);
    waiter.resolve({ err: constants.WASI_ESUCCESS, child });

    // Other waiters might have just lost the last child they could wait for
    parent.childWaiters = parent.childWaiters.filter(({ pid, resolve }) => {
      const canWait = this.canWaitFor(parent, pid);
      if (!canWait) resolve({ err: constants.WASI_ECHILD });
      return canWait;
    });
  }

  // Check if the process is `rootId` or one of its descendants
  private isInSubtree(id: number | null, rootId: number): boolean {
    while (id !== null && this.processInfos[id] !== undefined) {
      if (id === rootId) return true;
      id = this.processInfos[id].parentId;
    }
    return false;
  }

  async terminateProcess(id: number, exitNo: number = 0, signal: number = 0) {
    const process = this.processInfos[id];

    // We are exiting normally, but were killed with SIGKILL by the parent
    // or the other way around. This might happen when killing a process that
    // is waiting for its threads to finish
    if (process === undefined) {
        return;
    }
    if (process.id !== process.tgid) {
      this.terminateThread(id);
      return;
    }

    // close/flush all opened files to make sure written contents are saved to persistent storage
    if (process.id === process.tgid)
      this.processInfos[id].fds.tearDown();
    this.sharedMemory.detachAll(id);

    if (process.parentId !== null && this.processInfos[process.parentId] !== undefined) {
      const parent = this.processInfos[process.parentId];
      parent.isForeground = process.isForeground;
      parent.children = parent.children.filter((child) => child !== id);

      if (
        process.id === process.tgid &&
        process.parentLock === null &&
        !process.isOrphan // init doesn't have to wait for them
      )
        this.reportExitedChild(parent, {
          pid: id,
          pgid: process.pgid,
          exitCode: exitNo,
          signal,
        });

      if (process.id === process.tgid && !process.isOrphan)
        this.sendSignal(parent.id, constants.WASI_SIGCHLD);

    }

    const terminal = this.getTerminal(process.tty);

    // Give the terminal back to the parent, but only if it belongs to the
    // terminated process. It might be a background process that terminates
    // while another one is in the foreground.
    if (
      process.parentId !== null &&
      this.processInfos[process.parentId] !== undefined &&
      terminal !== undefined &&
      this.isInSubtree(terminal.foregroundPid, id)
    )
      terminal.foregroundPid =
        this.getTerminal(this.processInfos[process.parentId].tty) === terminal
          ? process.parentId
          : null;

    clearTimeout(process.timer?.timeout);
    process.stopWorker();
    this.terminateThreads(process);
    process.enterSyscall();
    this.terminatedCpuTime += process.cpuTime;

    // remove process from process array, this has to be done before terminating
    // the children so that they don't try to give the control back to it
    delete this.processInfos[id];

    if (process.sid === id) terminal?.sessionEnded(this);

    // The process that chose the foreground group is gone, go back to tracking
    // the foreground process
    if (terminal?.foregroundGroup?.owner === id)
      terminal.foregroundGroup = null;

    // Background children outlive their parent, init takes them over. Threads
    // and foreground children don't: the parent waits for the latter in the
    // spawn syscall, so terminating the parent has to stop them as well.
    const init = this.processInfos[this.initPid];
    process.children.forEach((childId) => {
      const child = this.processInfos[childId];
      if (child === undefined) return;

      if (
        init !== undefined &&
        child.id === child.tgid &&
        child.parentLock === null
      ) {
        child.parentId = init.id;
        child.isOrphan = true;
        init.children.push(childId);
        // Nobody else is going to continue it
        if (this.hasStoppedProgram(child)) {
          this.sendSignal(childId, constants.WASI_SIGHUP);
          this.sendSignal(childId, constants.WASI_SIGCONT);
        }
      } else {
        this.terminateProcess(
          childId,
          128 + constants.WASI_SIGKILL,
          constants.WASI_SIGKILL
        );
      }
    });

    const parent = this.processInfos[process.parentId];
    if (parent?.execChild === id) {
      // The parent does not exist from the point of view of other processes, it
      // terminates in the same way as the program that replaced it
      parent.execChild = null;
      this.terminateProcess(parent.id, exitNo, signal);
      return;
    }

    // notify parent that they can resume operation
    if (id !== this.initPid && process.parentLock != null) {
      Atomics.store(process.parentLock, 0, exitNo);
      Atomics.notify(process.parentLock, 0);
      parent?.leaveSyscall();
    }

    if (id === this.initPid) {
      window.alive = false;
      window.exitCode = exitNo;
    }
  }

  publishEvent(events: EventType, pid: number) {
    // The process might have been terminated together with its parent
    const process = this.processInfos[pid];
    if (process === undefined) return;

    // The program that replaced this one decides what to do
    if (process.execChild !== null) {
      this.publishEvent(events, process.execChild);
      return;
    }

    // Processes that handle signals get them instead of the events
    const handled = process.caughtSignals | process.ignoredSignals;
    if (
      (events & constants.WASI_EXT_EVENT_SIGINT) !== 0 &&
      (handled & (1 << constants.WASI_SIGINT)) !== 0
    ) {
      this.sendSignal(pid, constants.WASI_SIGINT);
      events &= ~constants.WASI_EXT_EVENT_SIGINT;
    }
    if ((events & constants.WASI_EXT_EVENT_WINCH) !== 0)
      this.sendSignal(pid, constants.WASI_SIGWINCH);

    // If sigint is published and target process doesn't override SIGINT, terminate process
    if (
      events & constants.WASI_EXT_EVENT_SIGINT &&
      !this.processInfos[pid].terminationNotifier
    ) {
      this.terminateProcess(
        pid,
        128 + constants.WASI_EXT_EVENT_SIGINT,
        constants.WASI_EXT_EVENT_SIGINT
      );
      return;
    }

    // events are stored only in contexts of event source descriptors
    // if a new event source is opened, it won't be able to read events
    // that happened in the past
    for (const descEntry of Object.values(this.processInfos[pid].fds.fdt)) {
      if (descEntry.desc instanceof EventSource) {
        descEntry.desc.sendEvents(events);
      }
    }
  }

  attachSigint(fd: number, pid: number): number {
    const eventDesc = this.processInfos[pid].fds.getDesc(fd);
    if (eventDesc === undefined) return constants.WASI_EBADF;

    if (!(eventDesc instanceof EventSource)) return constants.WASI_EINVAL;

    let stat;
    new Promise(
      (resolve: (ev: EventSourceDescriptor) => void, reject: () => void) => {
        stat = eventDesc.makeNotifier({ resolve, reject });

        if (stat === constants.WASI_ESUCCESS)
          this.processInfos[pid].terminationNotifier = eventDesc;
      }
    ).then((ev: EventSourceDescriptor) => {
      if (
        this.processInfos[pid] !== undefined &&
        this.processInfos[pid].terminationNotifier === ev
      )
        this.processInfos[pid].terminationNotifier = null;
    });

    return stat;
  }
}
