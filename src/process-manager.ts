import * as constants from "./constants.js";
import { EventSource, EventSourceDescriptor } from "./devices.js";
import { TopLevelFs } from "./filesystem/top-level-fs";
import { Descriptor, Fdflags } from "./filesystem/filesystem";
import { EventType } from "./types.js";
import syscallCallback from "./syscalls.js";
import {
  DriverManager,
  major,
} from "./filesystem/virtual-filesystem/devices/driver-manager.js";
import { Terminal, TerminalDriver } from "./filesystem/virtual-filesystem/terminals/terminal.js";
import { HtermDeviceDriver } from "./filesystem/virtual-filesystem/terminals/hterm-terminal.js";
import {
  getWasmImportedMemoryInfo,
  ModuleMemoryInfo,
} from "./memory-import.js";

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
export const SHELL_SCRIPT_MAGICNUMBER = 8483; // bytes of a shebang

export class DescriptorEntry {
  desc: Descriptor;
  fdFlags: Fdflags;

  constructor(desc: Descriptor) {
    if (desc === undefined) {
      throw "DescriptorEntry must not contain undefined descriptor!";
    }
    this.desc = desc;
    this.fdFlags = desc.getFdstat().fs_flags;
  }
}

export class FdTable {
  fdt: Record<number, DescriptorEntry> = {};
  private freeFds: number[] = [];
  private topFd: number;

  constructor(fds: Record<number, DescriptorEntry>) {
    this.fdt = { ...fds };
    this.topFd = Object.keys(fds).length - 1;
  }

  public clone(): FdTable {
    var fdTable = new FdTable([]);
    fdTable.freeFds = this.freeFds.slice(0);

    for (let key in this.fdt) {
      if ((this.fdt[key].fdFlags & constants.WASI_EXT_FDFLAG_CLOEXEC) === 0) {
        fdTable.fdt[key] = new DescriptorEntry(this.fdt[key].desc);
        fdTable.fdt[key].desc.duplicateFd();
      } else {
        fdTable.freeFds.push(Number(key));
      }
    }

    fdTable.freeFds.sort();
    fdTable.topFd = this.topFd;
    return fdTable;
  }

  public addFile(entry: Descriptor): number {
    if (entry === undefined) {
      throw "Entry is undefined";
    }
    let descEntry = new DescriptorEntry(entry);
    let fd = this.freeFds.shift();
    if (fd !== undefined) {
      this.fdt[fd] = descEntry;
      return fd;
    } else {
      fd = ++this.topFd;
      // User could take arbitrary fd number above topFd before so
      // we need to find first free fd
      while (this.fdt[fd] !== undefined) {
        fd = ++this.topFd;
      }
      this.fdt[fd] = descEntry;
      return fd;
    }
  }

  public freeFd(fd: number) {
    if (!(fd in this.fdt)) {
      throw "descriptor not present in descriptor table";
    }
    delete this.fdt[fd];
    this.freeFds.push(fd);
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
    this.prepareToStoreFd(fd);
    // We assume dstFd is closed!
    if (this.fdt[fd] !== undefined) {
      console.log(`setFd: overwrite opened fd = ${fd}`);
    }
    this.fdt[fd] = entry;
  }

  public duplicateFd(srcFd: number, dstFd: number) {
    this.prepareToStoreFd(dstFd);
    // We assume dstFd is closed!
    if (this.fdt[dstFd] !== undefined) {
      console.log(`duplicateFd: overwrite opened fd = ${dstFd}`);
    }
    this.fdt[dstFd] = new DescriptorEntry(this.fdt[srcFd].desc);
    this.fdt[dstFd].desc.duplicateFd();
  }

  private prepareToStoreFd(fd: number) {
    // When user want to use arbitary fd number then we drop
    // this number from freeFds array if exists
    let idx = this.freeFds.findIndex((element) => element == fd);
    if (idx >= 0) {
      this.freeFds.splice(idx, 1);
    }
  }

  tearDown() {
    return Promise.all(
      Object.values(this.fdt).map(async (fileDescriptor) => {
        if (fileDescriptor !== undefined) {
          if (fileDescriptor.desc !== undefined) {
            fileDescriptor.desc.close();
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

// Signals that do nothing by default. The last three should stop the process,
// but it is not supported.
const IGNORED_BY_DEFAULT =
  (1 << constants.WASI_SIGCHLD) |
  (1 << constants.WASI_SIGCONT) |
  (1 << constants.WASI_SIGURG) |
  (1 << constants.WASI_SIGWINCH) |
  (1 << constants.WASI_SIGTSTP) |
  (1 << constants.WASI_SIGTTIN) |
  (1 << constants.WASI_SIGTTOU);

type TTY = { maj: number; min: number } | null;

// Final state of a child process
export type ExitedChild = {
  pid: number;
  pgid: number;
  // Value passed to proc_exit or 128 + signal if the process was killed
  exitCode: number;
  // Number of the signal that killed the process or 0 if it exited on its own
  signal: number;
};

export type WaitResult = { err: number; child?: ExitedChild };

type ChildWaiter = {
  pid: number;
  resolve: (result: WaitResult) => void;
};

export class ProcessInfo {
  public shouldEcho = true;
  // The parent terminated first and init took the process over
  public isOrphan = false;
  // Process group, inherited from the parent
  public pgid: number;
  // Masks of signals, bit n stands for signal n. The process itself has to run
  // the handlers of caught signals, so they are only collected here.
  public caughtSignals = 0;
  public ignoredSignals = 0;
  // Memory shared with the worker, it can check it without a syscall
  public readonly signalState = new Int32Array(
    new SharedArrayBuffer(4 * constants.SIGNAL_STATE_SIZE)
  );
  // Foreground child that replaced the process, see `exec` in the spawn syscall
  public execChild: number | null = null;
  // Stops the syscall that the process is waiting for
  public interrupt: (() => void) | null = null;
  public terminationNotifier: EventSource | null = null;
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
  }

  get pendingSignals(): number {
    return Atomics.load(this.signalState, constants.SIGNAL_STATE_PENDING);
  }

  set pendingSignals(mask: number) {
    Atomics.store(this.signalState, constants.SIGNAL_STATE_PENDING, mask);
  }
}

export default class ProcessManager {
  public nextProcessId = 0;
  public compiledModules: Record<string, WebAssembly.Module> = {};
  public moduleMemoryInfos: Record<string, ModuleMemoryInfo> = {};

  constructor(
    private readonly scriptName: string,
    public readonly filesystem: TopLevelFs,
    public driverManager: DriverManager,
    public processInfos: Record<number, ProcessInfo> = {}
  ) {}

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
    const worker = new Worker(this.scriptName, { type: "module" });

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
      this.processInfos[id].ignoredSignals = parent.ignoredSignals;
    }

    worker.onmessage = (event) => this.syscallCallback(event, this);

    if (isForeground && tty !== null) {
      const __driver = this.driverManager.getDriver(tty.maj);
      const term = (__driver as TerminalDriver).terminals[tty.min];
      if (term != null) term.foregroundPid = id;
    }

    let hasShebang = false;
    let interpreter = "";
    let interpreterArg = "";

    // save compiled module to cache
    // TODO: this will run into trouble if file is replaced after first usage (cached version will be invalid)
    try {
      if (!this.compiledModules[command]) {
        const { err, desc } = await this.filesystem.open(
          command,
          constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW
        );
        if (err !== constants.WASI_ESUCCESS) {
          console.error(`No such binary: ${command}`);
          await this.terminateProcess(id, err);
          return err;
        }

        const { err: readErr, buffer } = await desc.read(4);

        if (readErr !== constants.WASI_ESUCCESS) {
          console.error(`Failed to read the magic number from a file: ${readErr}`);
          await this.terminateProcess(id, readErr);
          await desc.close();
          return readErr;
        }

        const headerView = new Uint32Array(buffer);

        const isExecutable = headerView[0] === WASM_EXECUTABLE_MAGICNUMBER;
        hasShebang = (headerView[0] & 0xFFFF) === SHELL_SCRIPT_MAGICNUMBER;

        if (!isExecutable && !hasShebang) {
          await this.terminateProcess(id, constants.WASI_ENOEXEC);
          await desc.close();
          return constants.WASI_ENOEXEC;
        }

        if (hasShebang) {
          const maxShebangLength = 128;

          await desc.seek(2n, constants.WASI_WHENCE_SET);
          let buf;

          try {
            buf = new TextDecoder("UTF-8", { fatal: true }).decode((await desc.read(maxShebangLength)).buffer);
          } catch (_) {
            await this.terminateProcess(id, constants.WASI_ENOEXEC);
            await desc.close();
            return constants.WASI_ENOEXEC;
          }

          await desc.close();

          if (!buf.includes("\n") && !buf.includes(" ")) {
            await this.terminateProcess(id, constants.WASI_ENOEXEC);
            return constants.WASI_ENOEXEC;
          }

          const line = buf.split("\n")[0].trim();
          const separatorIndex = line.indexOf(" ");

          if (separatorIndex === -1) interpreter = line;
          else {
            interpreter = line.slice(0, separatorIndex);
            interpreterArg = line.slice(separatorIndex + 1);
          }

          const { desc: interpreterDesc, err } = await this.filesystem.open(
            interpreter,
            constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW
          );

          if (err === constants.WASI_ESUCCESS) {
            const buffer = (await interpreterDesc.arrayBuffer()).buffer;
            await interpreterDesc.close();

            if (!this.compiledModules[interpreter]) {
              this.moduleMemoryInfos[interpreter] =
                getWasmImportedMemoryInfo(buffer);
              this.compiledModules[interpreter] =
                await WebAssembly.compile(buffer);
            }
          } else {
            console.error(`No such shell: ${interpreter}`);
            await this.terminateProcess(id, constants.WASI_ENOENT);
            return constants.WASI_ENOENT;
          }
        } else if (isExecutable) {
          const buffer = (await desc.arrayBuffer()).buffer;
          await desc.close();
          this.moduleMemoryInfos[command] = getWasmImportedMemoryInfo(buffer);
          this.compiledModules[command] = await WebAssembly.compile(buffer);
        }
      }
    } catch (e) {
      let errno;
      if (
        (e as Error).message ===
        "WebAssembly.compile(): BufferSource argument is empty"
      ) {
        errno = constants.WASI_ESUCCESS;
      } else {
        errno = constants.WASI_ENOEXEC;
      }
      await this.terminateProcess(id, errno);
      throw Error("invalid binary");
    }

    if (hasShebang) {
      if (interpreter === "") {
        await this.terminateProcess(id, constants.WASI_ENOEXEC);
        return constants.WASI_ENOEXEC;
      }

      const interpreterPaths = interpreter.split("/");
      const shellName = interpreterPaths[interpreterPaths.length - 1];

      args[0] = command;

      if (interpreterArg !== "")
        args.unshift(interpreterArg);

      args.unshift(shellName);
      command = interpreter;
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
      // TODO: pass module through SharedArrayBuffer to save on copying time (it seems to be a big bottleneck)
      this.processInfos[id].worker.postMessage([
        "start",
        this.compiledModules[command],
        id,
        args,
        env,
        this.moduleMemoryInfos[command],
        this.processInfos[id].signalState,
      ]);
    }

    return id;
  }

  async spawnThread(
    processId: number,
    processMemory: WebAssembly.Memory,
    startArgsPtr: number,
  ): Promise<number> {
    const id = this.nextProcessId++;
    const worker = new Worker(this.scriptName, { type: "module" });

    const process = this.processInfos[processId];

    if (process === undefined) {
      return -constants.WASI_ENOENT;
    }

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

    process["children"].push(id);

    worker.onmessage = (event) => this.syscallCallback(event, this);
    const module = this.compiledModules[process.cmd];

    this.processInfos[id].worker.postMessage([
      "start_thread",
      module,
      id,
      processMemory,
      startArgsPtr,
      process.env,
    ]);

    return id;
  }

  private getTerminal(tty: TTY): Terminal | undefined {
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

  processesInGroup(pgid: number): number[] {
    return Object.values(this.processInfos)
      .filter((process) => process.pgid === pgid && process.id === process.tgid)
      .map((process) => process.id);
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
      // Processes can not be stopped
      if (signal === constants.WASI_SIGSTOP) return constants.WASI_ENOTSUP;

      if ((process.ignoredSignals & bit) !== 0) return constants.WASI_ESUCCESS;

      if ((process.caughtSignals & bit) !== 0) {
        process.pendingSignals |= bit;
        process.interrupt?.();
        return constants.WASI_ESUCCESS;
      }

      if (
        signal === constants.WASI_SIGINT &&
        process.terminationNotifier !== null
      ) {
        this.publishEvent(constants.WASI_EXT_EVENT_SIGINT, pid);
        return constants.WASI_ESUCCESS;
      }

      // Like in Linux, init gets only signals that it has a handler for
      if ((IGNORED_BY_DEFAULT & bit) !== 0 || pid === 0)
        return constants.WASI_ESUCCESS;
    }

    // When a command terminates on a fatal signal whose number is N, Bash uses
    // the value 128+N as the exit status.
    this.terminateProcess(pid, 128 + signal, signal);
    return constants.WASI_ESUCCESS;
  }

  // Wait for a blocking operation that a signal can interrupt. `interrupt`
  // should make it return as soon as possible.
  async interruptible<T>(
    pid: number,
    operation: () => Promise<T>,
    interrupt: () => void
  ): Promise<T> {
    const process = this.processInfos[pid];
    const promise = operation();
    process.interrupt = interrupt;
    try {
      return await promise;
    } finally {
      process.interrupt = null;
    }
  }

  // Return pending signals and forget them. If there are none and `wait` is
  // set, wait for any.
  async takeSignals(pid: number, wait: boolean): Promise<number> {
    const process = this.processInfos[pid];

    if (process.pendingSignals === 0 && wait)
      await new Promise<void>((resolve) => {
        process.interrupt = resolve;
      });

    process.interrupt = null;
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
  // for them.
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

    if (!this.canWaitFor(parent, pid))
      return Promise.resolve({ err: constants.WASI_ECHILD });

    if ((options & constants.WASI_EXT_WNOHANG) !== 0)
      return Promise.resolve({ err: constants.WASI_ESUCCESS });

    return new Promise((resolve) => {
      parent.childWaiters.push({ pid, resolve });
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

    // close/flush all opened files to make sure written contents are saved to persistent storage
    if (process.id === process.tgid)
      this.processInfos[id].fds.tearDown();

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
      terminal.foregroundPid = process.parentId;

    // The process that chose the foreground group is gone, go back to tracking
    // the foreground process
    if (terminal?.foregroundGroup?.owner === id)
      terminal.foregroundGroup = null;

    process.worker.terminate();

    // remove process from process array, this has to be done before terminating
    // the children so that they don't try to give the control back to it
    delete this.processInfos[id];

    // Background children outlive their parent, init takes them over. Threads
    // and foreground children don't: the parent waits for the latter in the
    // spawn syscall, so terminating the parent has to stop them as well.
    const init = this.processInfos[0];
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
    if (id !== 0 && process.parentLock != null) {
      Atomics.store(process.parentLock, 0, exitNo);
      Atomics.notify(process.parentLock, 0);
    }

    if (id=== 0) {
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
