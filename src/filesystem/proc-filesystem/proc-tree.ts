import * as constants from "../../constants.js";
import { VERSION_BANNER } from "../../kernel-log.js";
import ProcessManager, { ProcessInfo } from "../../process-manager.js";
import { Filestat, getInodeRandom } from "../filesystem.js";

let processManager: ProcessManager;
// The process that opens the file, it is not shown as sleeping
let readerPid: number;

// Times in proc are in milliseconds, so there are 1000 clock ticks per second.
// Boot is the time when the page was opened.
const getUptime = () => Math.round(performance.now());

const getCommand = (info: ProcessInfo) => info.cmd.split("/").pop();

// CPU time of a process with all its threads or of a single thread
function getCpuTime(info: ProcessInfo, isThread: boolean): number {
  const infos = Object.values(processManager.processInfos).filter((other) =>
    isThread ? other === info : other.tgid === info.tgid
  );
  return Math.round(
    infos.reduce(
      (sum, { cpuTime, runningTime }) => sum + cpuTime + runningTime,
      0
    )
  );
}

function getState(info: ProcessInfo): string {
  if (processManager.processInfos[info.tgid]?.continueWaiters != null) return "T";
  return info.isWaiting && info.id !== readerPid ? "S" : "R";
}

const STATE_NAMES: Record<string, string> = {
  R: "running",
  S: "sleeping",
  T: "stopped",
};

// Memory of a process in pages of WebAssembly
function getPages(info: ProcessInfo): number {
  const main = processManager.processInfos[info.tgid] ?? info;
  return Atomics.load(main.signalState, constants.PROCESS_STATE_MEMORY);
}

const getThreads = (info: ProcessInfo) =>
  Object.values(processManager.processInfos).filter(
    ({ tgid }) => tgid === info.tgid
  ).length;

// A program run by exec has the parent of the process that it replaced
function getParentId(info: ProcessInfo): number | null {
  let { id, parentId } = info;
  for (;;) {
    const parent = processManager.processInfos[parentId];
    if (parent === undefined || parent.execChild !== id) return parentId;
    ({ id, parentId } = parent);
  }
}

// The program that runs instead of a process after exec has its own number. Only
// the program is in the list, and both numbers lead to its directory.
function getRunningProgram(pid: number): number {
  while (processManager.processInfos[pid]?.execChild != null)
    pid = processManager.processInfos[pid].execChild;
  return pid;
}

// Names of filesystems accepted by mount
const FILESYSTEM_TYPES: Record<string, string> = {
  VirtualFilesystem: "vfs",
  FsaFilesystem: "fsa",
  DeviceFilesystem: "devfs",
  ProcFilesystem: "proc",
};

export function initialize(pm: ProcessManager): void {
  processManager = pm;
}

export function getTopLevelNode(pid: number): TopLevelDirectory {
  readerPid = pid;
  return new TopLevelDirectory(pid);
}

export interface ProcNode {
  getFilestat(): Filestat;
}

export interface ProcDirectory extends ProcNode {
  listNodes(): { err: number; nodes: Record<string, ProcNode> };
  getNode(name: string): { err: number; node?: ProcNode };
}

export interface ProcFile extends ProcNode {
  read(): string;
  write(buffer: ArrayBuffer): { err: number; written: bigint };
}

export interface ProcSymlink extends ProcNode {
  read(): string;
  write(buffer: ArrayBuffer): { err: number; written: bigint };
}

abstract class AbstractProcSymlink implements ProcSymlink {
  private static get filestat() {
    return {
      dev: 1n,
      ino: getInodeRandom(),
      filetype: constants.WASI_FILETYPE_SYMBOLIC_LINK,
      nlink: 1n,
      size: 0n,
      mtim: 0n,
      atim: 0n,
      ctim: 0n,
    };
  }

  constructor() {}

  getFilestat() {
    return AbstractProcSymlink.filestat;
  }

  abstract read(): string;

  write(_buffer: ArrayBuffer): { err: number; written: bigint } {
    return {
      err: constants.WASI_EACCES,
      written: 0n,
    };
  }
}

abstract class AbstractProcFile implements ProcFile {
  private static get filestat() {
    return {
      dev: 1n,
      ino: getInodeRandom(),
      filetype: constants.WASI_FILETYPE_REGULAR_FILE,
      nlink: 1n,
      size: 0n,
      mtim: 0n,
      atim: 0n,
      ctim: 0n,
    };
  }

  getFilestat(): Filestat {
    return AbstractProcFile.filestat;
  }

  abstract read(): string;

  write(_buffer: ArrayBuffer): { err: number; written: bigint } {
    return {
      err: constants.WASI_EACCES,
      written: 0n,
    };
  }
}

abstract class AbstractProcDirectory implements ProcDirectory {
  private static get filestat() {
    return {
      dev: 1n,
      ino: getInodeRandom(),
      filetype: constants.WASI_FILETYPE_DIRECTORY,
      nlink: 1n,
      size: 0n,
      mtim: 0n,
      atim: 0n,
      ctim: 0n,
    };
  }

  constructor(protected pid: number) {}

  protected abstract getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  >;

  getFilestat(): Filestat {
    return AbstractProcDirectory.filestat;
  }

  listNodes(): { err: number; nodes: Record<string, ProcNode> } {
    let nodes: Record<string, ProcNode> = {};

    for (const [name, callback] of Object.entries(this.getSpecialNodes()))
      nodes[name] = new callback(this.pid);

    return {
      err: constants.WASI_ESUCCESS,
      nodes,
    };
  }

  getNode(name: string): { err: number; node?: ProcNode } {
    if (name === "")
      return {
        err: constants.WASI_ESUCCESS,
        node: this,
      };

    if (name in this.getSpecialNodes()) {
      return {
        err: constants.WASI_ESUCCESS,
        node: new (this.getSpecialNodes()[name])(this.pid),
      };
    } else {
      return {
        err: constants.WASI_ENOENT,
        node: undefined,
      };
    }
  }
}

// Programs for jswasi expect this format
class MountinfoFile extends AbstractProcFile {
  read(): string {
    return (
      Object.entries(processManager.filesystem.getMounts())
        .map(([mountPoint, fs]) => `${mountPoint} ${fs.fsname()}`)
        .join("\n") + "\n"
    );
  }
}

const escapePath = (path: string) =>
  path.replace(
    /[ \t\n\\]/g,
    (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`
  );

// The format of mountinfo in Linux, wasi_posix opens this file instead
class LinuxMountinfoFile extends AbstractProcFile {
  read(): string {
    const mounts = Object.entries(processManager.filesystem.getMounts());
    return mounts
      .map(([mountPoint, fs], index) => {
        const type = FILESYSTEM_TYPES[fs.fsname()] ?? fs.fsname();
        // The longest path that contains the mount point is its parent
        let parent = 0;
        let length = 0;
        mounts.forEach(([path], i) => {
          const isParent = i !== index && (path === "/" || mountPoint.startsWith(`${path}/`));
          if (isParent && path.length > length) [parent, length] = [i + 1, path.length];
        });
        const id = index + 1;
        return `${id} ${parent} 0:${id} / ${escapePath(mountPoint)} rw - ${type} ${type} rw\n`;
      })
      .join("");
  }
}

// The format of /proc/mounts in Linux
class MountsFile extends AbstractProcFile {
  read(): string {
    return Object.entries(processManager.filesystem.getMounts())
      .map(([mountPoint, fs]) => {
        const type = FILESYSTEM_TYPES[fs.fsname()] ?? fs.fsname();
        return `${type} ${escapePath(mountPoint)} ${type} rw 0 0\n`;
      })
      .join("");
  }
}

class MountsSymlink extends AbstractProcSymlink {
  read(): string {
    return "self/mounts";
  }
}

class FilesystemsFile extends AbstractProcFile {
  read(): string {
    return Object.values(FILESYSTEM_TYPES)
      .map((type) => `nodev\t${type}\n`)
      .join("");
  }
}

class CpuinfoFile extends AbstractProcFile {
  read(): string {
    return Array.from(
      { length: processManager.getCpus() },
      (_, index) =>
        `processor\t: ${index}\n` +
        `model name\t: WebAssembly\n` +
        `address sizes\t: 32 bits virtual\n\n`
    ).join("");
  }
}

class VersionFile extends AbstractProcFile {
  read(): string {
    return `${VERSION_BANNER}\n`;
  }
}

class UptimeFile extends AbstractProcFile {
  read(): string {
    const seconds = (ms: number) => (ms / 1000).toFixed(2);
    return `${seconds(getUptime())} ${seconds(getSystemTimes().idle)}\n`;
  }
}

class LoadavgFile extends AbstractProcFile {
  read(): string {
    const infos = Object.values(processManager.processInfos);
    const running = infos.filter((info) => getState(info) === "R").length;
    const load = processManager.loadAverage.map((value) => value.toFixed(2));
    return `${load.join(" ")} ${running}/${infos.length} ${processManager.nextProcessId - 1}\n`;
  }
}

function getSystemTimes(): { cpus: number; user: number; idle: number } {
  const cpus = processManager.getCpus();
  const user = Object.values(processManager.processInfos).reduce(
    (sum, info) => sum + getCpuTime(info, true),
    Math.round(processManager.terminatedCpuTime)
  );
  return { cpus, user, idle: Math.max(0, cpus * getUptime() - user) };
}

class SystemStatFile extends AbstractProcFile {
  read(): string {
    const { cpus, user, idle } = getSystemTimes();
    const infos = Object.values(processManager.processInfos);
    const running = infos.filter((info) => getState(info) === "R").length;
    const blocked = 0;

    // user, nice, system, idle, iowait, irq, softirq, steal, guest, guest_nice.
    const times = (name: string, share: number) =>
      `${name} ${Math.round(user / share)} 0 0 ${Math.round(idle / share)} 0 0 0 0 0 0\n`;
    // It is not known which processor runs a process, so each has an equal share
    return (
      times("cpu ", 1) +
      Array.from({ length: cpus }, (_, i) => times(`cpu${i}`, cpus)).join("") +
      `ctxt 0\n` +
      `btime ${Math.floor(performance.timeOrigin / 1000)}\n` +
      `processes ${processManager.nextProcessId}\n` +
      `procs_running ${running}\n` +
      `procs_blocked ${blocked}\n`
    );
  }
}

class CmdlineFile extends AbstractProcFile {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    return processManager.processInfos[this.pid].args
      .map((arg) => `${arg}\0`)
      .join("");
  }
}

class CommFile extends AbstractProcFile {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    return `${getCommand(processManager.processInfos[this.pid])}\n`;
  }
}

// size, resident, shared, text, lib, data, dt
class StatmFile extends AbstractProcFile {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    const pages = getPages(processManager.processInfos[this.pid]);
    return `${pages} ${pages} 0 0 0 ${pages} 0\n`;
  }
}

class ExeSymlink extends AbstractProcSymlink {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    return processManager.processInfos[this.pid].cmd;
  }
}

class MeminfoFile extends AbstractProcFile {
  // kB in /proc/meminfo means kiB
  private toKBWithPadding(val: number): string {
    return `${(val / 1024).toFixed(0).toString()} kB`.padStart(10, " ");
  }

  read(): string {
    const { total: totalMemory, used } = processManager.getMemory();
    const freeMemory = totalMemory - used;

    let output = "";

    output += `MemTotal:        ${this.toKBWithPadding(totalMemory)}\n`;
    output += `MemFree:         ${this.toKBWithPadding(freeMemory)}\n`;
    output += `MemAvailable:    ${this.toKBWithPadding(freeMemory)}\n`;

    return output;
  }
}

class StatusFile extends AbstractProcFile {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    const processInfo = processManager.processInfos[this.pid];

    const cmd = processInfo.cmd.split("/");
    const name = cmd[cmd.length - 1];

    const state = getState(processInfo);
    const memory = `${(getPages(processInfo) * constants.WASM_PAGE_SIZE) / 1024} kB`;
    // Bit n - 1 stands for signal n here, unlike in the kernel
    const signals = (mask: number) =>
      (mask >>> 1).toString(16).padStart(16, "0");

    // Normally init system has pid of 1 and ppid of 0 (the scheduler)
    // but for us init is at pid 0 and ppid null, which will be mapped to -1 here
    const status =
      `Name:\t${name}\n` +
      `State:\t${state} (${STATE_NAMES[state]})\n` +
      `Tgid:\t${processInfo.tgid}\n` +
      `Pid:\t${this.pid}\n` +
      `PPid:\t${getParentId(processInfo) ?? -1}\n` +
      `Uid:\t0\t0\t0\t0\n` +
      `Gid:\t0\t0\t0\t0\n` +
      `VmSize:\t${memory}\n` +
      `VmRSS:\t${memory}\n` +
      `Threads:\t${getThreads(processInfo)}\n` +
      `SigPnd:\t${signals(processInfo.pendingSignals)}\n` +
      `SigIgn:\t${signals(processInfo.ignoredSignals)}\n` +
      `SigCgt:\t${signals(processInfo.caughtSignals)}\n`;

    return status;
  }
}

// All fields of the file in Linux, zeros stand for the unknown ones. Unlike in
// Linux, the page size is 64 kB and there are 1000 clock ticks per second.
class StatFile extends AbstractProcFile {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    const info = processManager.processInfos[this.pid];
    const comm = getCommand(info);

    const utime = getCpuTime(info, this.pid !== info.tgid);
    // since boot
    const startTime = Math.max(
      0,
      Math.round(info.timestamp - performance.timeOrigin)
    );
    // The time that the kernel spends on syscalls is not measured
    const stime = 0;
    const cutime = 0;
    const cstime = 0;

    const pgrp = info.pgid;
    const terminal = processManager.getTerminal(info.tty);
    const tpgid =
      terminal?.foregroundGroup?.pgid ??
      processManager.processInfos[terminal?.foregroundPid]?.pgid ??
      -1;

    const pages = getPages(info);
    const priority = 20;
    const nice = 0;

    let tty = info.tty;
    let ttyNumber = 0;

    if (tty !== null) {
      ttyNumber |= tty.min & 0xff;
      ttyNumber |= tty.maj << 8;
      ttyNumber |= (tty.min & ~0xff) << 12;
    }

    const fields = [
      this.pid, `(${comm})`, getState(info), getParentId(info) ?? 0, pgrp,
      info.sid,
      ttyNumber, tpgid,
      0, 0, 0, 0, 0, // flags, minflt, cminflt, majflt, cmajflt
      utime, stime, cutime, cstime, priority, nice, getThreads(info),
      0, // itrealvalue
      startTime, pages * constants.WASM_PAGE_SIZE, pages,
      0, 0, 0, 0, 0, 0, // rsslim, startcode, endcode, startstack, kstkesp, kstkeip
      info.pendingSignals >>> 1,
      0, // blocked, only the process knows it
      info.ignoredSignals >>> 1, info.caughtSignals >>> 1,
      0, 0, 0, // wchan, nswap, cnswap
      constants.WASI_SIGCHLD, // exit_signal
      0, 0, 0, 0, 0, 0, // processor, rt_priority, policy, delayacct_blkio_ticks, guest_time, cguest_time
      0, 0, 0, 0, 0, 0, 0, // start_data, end_data, start_brk, arg_start, arg_end, env_start, env_end
      0, // exit_code
    ];
    return `${fields.join(" ")}\n`;
  }
}

class EnvironFile extends AbstractProcFile {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    const env = processManager.processInfos[this.pid].env;
    let envString = "";

    for (const [key, value] of Object.entries(env))
      envString += `${key}=${value}\0`;

    return envString;
  }
}

class SelfSymlink extends AbstractProcSymlink {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    return this.pid.toString();
  }
}

class CwdSymlink extends AbstractProcSymlink {
  constructor(private pid: number) {
    super();
  }

  read(): string {
    return processManager.processInfos[this.pid].cwd;
  }
}

class ResetFile extends AbstractProcFile {
  constructor() {
    super();
  }

  read(): string {
    return "";
  }

  override write(buffer: ArrayBuffer): { err: number; written: bigint } {
    location.reload();
    return {
      err: constants.WASI_ESUCCESS,
      written: BigInt(buffer.byteLength),
    };
  }
}

class SysDirectory extends AbstractProcDirectory implements ProcNode {
  private static readonly specialNodes: Record<
    string,
    new (pid: number) => ProcNode
  > = {
    reset: ResetFile,
  };

  protected override getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  > {
    return SysDirectory.specialNodes;
  }
}

export class TopLevelDirectory extends AbstractProcDirectory {
  private static readonly specialNodes: Record<
    string,
    new (pid: number) => ProcNode
  > = {
    self: SelfSymlink,
    sys: SysDirectory,
    mounts: MountsSymlink,
    filesystems: FilesystemsFile,
    cpuinfo: CpuinfoFile,
    stat: SystemStatFile,
    version: VersionFile,
    uptime: UptimeFile,
    loadavg: LoadavgFile,
    meminfo: MeminfoFile,
  };

  protected override getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  > {
    return TopLevelDirectory.specialNodes;
  }

  override listNodes(): { err: number; nodes: Record<string, ProcNode> } {
    let nodes: Record<string, ProcNode> = super.listNodes().nodes;

    for (const [pid, process] of Object.entries(processManager.processInfos)) {
      const numPid = Number(pid)
      // Linux does not show lightweight processes when
      // listing the contents of /proc, even though they can be
      // entered and read
      if (numPid === process.tgid && process.execChild == null)
        nodes[pid.toString()] = new ProcessDirectory(numPid);
    }

    return {
      err: constants.WASI_ESUCCESS,
      nodes,
    };
  }

  override getNode(name: string): { err: number; node?: ProcNode } {
    if (name === "") {
      return { err: constants.WASI_ESUCCESS, node: this };
    }

    const num = Number(name);
    if (!isNaN(num)) {
      if (processManager.processInfos[num] !== undefined) {
        return {
          err: constants.WASI_ESUCCESS,
          node: new ProcessDirectory(getRunningProgram(num)),
        };
      }
    }

    return super.getNode(name);
  }
}

class TaskListDirectory extends AbstractProcDirectory {
  constructor(private tgid: number) {
    super(tgid);
  }

  override listNodes(): { err: number; nodes: Record<string, ProcNode> } {
    const nodes: Record<string, ProcNode> = {};

    for (const [pid, proc] of Object.entries(processManager.processInfos))
      if (proc.tgid === this.tgid) nodes[pid.toString()] = new TaskDirectory(Number(pid));

    return {
      err: constants.WASI_ESUCCESS,
      nodes,
    };
  }

  override getNode(name: string): { err: number; node?: ProcNode } {
    const numPid = Number(name);
    if (isNaN(numPid))
      return {
        err: constants.WASI_ENOENT,
        node: undefined,
      };

    const process = processManager.processInfos[numPid];
    if (process === undefined)
      return {
        err: constants.WASI_ENOENT,
        node: undefined,
      };

    if (process.tgid === this.tgid)
      return {
        err: constants.WASI_ESUCCESS,
        node: new TaskDirectory(numPid),
      };

    return {
      err: constants.WASI_ENOENT,
      node: undefined,
    };
  }

  protected override getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  > {
    return {};
  }
}

// Points to the file that the descriptor is open on. Opening the link opens the
// file again, so the new descriptor has its own cursor and access rights.
class FdSymlink extends AbstractProcSymlink {
  constructor(private pid: number, private fd: number) {
    super();
  }

  read(): string {
    const desc = processManager.processInfos[this.pid].fds.getDesc(this.fd);
    // Descriptors created by the kernel, for instance event sources
    return desc.getPath() ?? "anon_inode:[jswasi]";
  }
}

class FdDirectory extends AbstractProcDirectory {
  override listNodes(): { err: number; nodes: Record<string, ProcNode> } {
    const { fds } = processManager.processInfos[this.pid];
    const nodes: Record<string, ProcNode> = {};

    for (const fd of Object.keys(fds.fdt))
      if (fds.getDesc(Number(fd)) !== undefined)
        nodes[fd] = new FdSymlink(this.pid, Number(fd));

    return { err: constants.WASI_ESUCCESS, nodes };
  }

  override getNode(name: string): { err: number; node?: ProcNode } {
    if (name === "") return { err: constants.WASI_ESUCCESS, node: this };

    const { fds } = processManager.processInfos[this.pid];
    if (!/^\d+$/.test(name) || fds.getDesc(Number(name)) === undefined)
      return { err: constants.WASI_ENOENT, node: undefined };

    return {
      err: constants.WASI_ESUCCESS,
      node: new FdSymlink(this.pid, Number(name)),
    };
  }

  protected override getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  > {
    return {};
  }
}

class TaskDirectory extends AbstractProcDirectory implements ProcNode {
  protected static readonly specialNodes: Record<
    string,
    new (pid: number) => ProcNode
  > = {
    mountinfo: MountinfoFile,
    status: StatusFile,
    environ: EnvironFile,
    stat: StatFile,
    statm: StatmFile,
    cmdline: CmdlineFile,
    comm: CommFile,
    mounts: MountsFile,
    cwd: CwdSymlink,
    exe: ExeSymlink,
    fd: FdDirectory,
  };

  protected override getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  > {
    return TaskDirectory.specialNodes;
  }

  // It is not in the list, because Linux does not have this file
  override getNode(name: string): { err: number; node?: ProcNode } {
    if (name === "linux_mountinfo")
      return { err: constants.WASI_ESUCCESS, node: new LinuxMountinfoFile() };
    return super.getNode(name);
  }
}

class ProcessDirectory extends TaskDirectory implements ProcNode {
  protected static override readonly specialNodes: Record<
    string,
    new (pid: number) => ProcNode
  > = {
    ...TaskDirectory.specialNodes,
    task: TaskListDirectory,
  };

  protected override getSpecialNodes(): Record<
    string,
    new (pid: number) => ProcNode
  > {
    return ProcessDirectory.specialNodes;
  }
}
