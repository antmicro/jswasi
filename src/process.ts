/* eslint-disable camelcase */
import * as constants from "./constants.js";
import { instantiate } from "./instantiate.js";
import * as utils from "./utils.js";
import { LookupFlags } from "./filesystem/filesystem.js";
import {
  ChdirArgs,
  GetCwdArgs,
  FdCloseArgs,
  FdFdstatGetArgs,
  FdPrestatDirNameArgs,
  FdPrestatGetArgs,
  FdReadArgs,
  FdReaddirArgs,
  FdSeekArgs,
  FdTellArgs,
  FdWriteArgs,
  GetPidArgs,
  IsAttyArgs,
  PathCreateDirectoryArgs,
  FilestatGetArgs,
  PathLinkArgs,
  PathOpenArgs,
  PathReadlinkArgs,
  PathRemoveEntryArgs,
  PathSymlinkArgs,
  Redirect,
  SetEchoArgs,
  SetEnvArgs,
  SpawnArgs,
  PathRenameArgs,
  FilestatSetTimesArgs,
  ClockSub,
  FdReadWriteSub,
  FdEventSub,
  PollOneoffArgs,
  EventSourceArgs,
  CleanInodesArgs,
  AttachSigIntArgs,
  MountArgs,
  KillArgs,
  WaitpidArgs,
  SignalActionsArgs,
  TakeSignalsArgs,
  SetTimerArgs,
  FdSyncArgs,
  FilestatSetSizeArgs,
  SetpgidArgs,
  SetsidArgs,
  ForkArgs,
  GetpgidArgs,
  KlogctlArgs,
  IoctlArgs,
  FdRenumberArgs,
  EventType,
  POLL_EVENT_BUFSIZE,
  FdFdstatSetFlagsArgs,
  UmountArgs,
  InotifyArgs,
  MknodArgs,
  SocketArgs,
  UnameArgs,
  StatfsArgs,
  ThreadSpawnArgs,
} from "./types.js";
import { SharedMemoryMappings } from "./shared-memory-mapping.js";
import type { Attachment } from "./shared-memory.js";
import { DynamicLinker, Library } from "./dynamic-linker.js";
import { FramebufferMapping } from "./framebuffer-mapping.js";
import { ModuleMemoryInfo } from "./memory-import.js";

type ptr = number;

type WASIModuleImports = {
  wasi_snapshot_preview1: WASICallbacks;
  wasi_unstable: WASICallbacks;
  wasi: WASIThreadsCallbacks,
  env?: {
    memory: WebAssembly.Memory;
  };
  jswasi_dl?: WebAssembly.ModuleImports;
};

type WASICallbacks = {
  // official syscalls
  environ_sizes_get: (environCountPtr: ptr, environSizePtr: ptr) => number;
  environ_get: (environ: ptr, environBuf: ptr) => number;
  args_sizes_get: (argc: ptr, argvBufSize: ptr) => number;
  args_get: (argv: ptr, argvBuf: ptr) => number;

  fd_prestat_get: (fd: number, buf: ptr) => number;
  fd_fdstat_get: (fd: number, buf: ptr) => number;
  fd_prestat_dir_name: (fd: number, pathPtr: ptr, pathLen: number) => number;
  fd_readdir: (
    fd: number,
    buf: ptr,
    bufLen: number,
    cookie: bigint,
    bufUsedPtr: ptr,
  ) => number;
  fd_filestat_get: (fd: number, buf: ptr) => number;
  fd_read: (fd: number, iovs: ptr, iovsLen: number, nRead: ptr) => number;
  fd_write: (fd: number, iovs: ptr, iovsLen: number, nWritten: ptr) => number;
  fd_seek: (
    fd: number,
    offset: BigInt,
    whence: number,
    newOffset: ptr,
  ) => number;
  fd_close: (fd: number) => number;
  fd_datasync: (fd: number) => number;
  fd_filestat_set_size: (fd: number, size: bigint) => number;
  fd_sync: (fd: number) => number;
  fd_advise: any;
  fd_allocate: any;
  fd_fdstat_set_flags: any;
  fd_fdstat_set_rights: any;
  fd_tell: (fd: number, pos: ptr) => number;
  fd_pread: (
    fd: number,
    iovs: ptr,
    iovsLen: number,
    offset: bigint,
    nRead: ptr,
  ) => number;
  fd_filestat_set_times: (
    fd: number,
    st_atim: bigint,
    st_mtim: bigint,
    fst_flags: number,
  ) => number;
  fd_advice: any;
  fd_pwrite: (
    fd: number,
    iovs: ptr,
    iovsLen: number,
    offset: bigint,
    nWritten: ptr,
  ) => number;
  fd_renumber: any;

  path_filestat_set_times: (
    fd: number,
    flags: LookupFlags,
    path: ptr,
    path_len: number,
    st_atim: bigint,
    st_mtim: bigint,
    fst_flags: number,
  ) => number;
  path_filestat_get: (
    fd: number,
    lookupFlags: LookupFlags,
    pathPtr: ptr,
    pathLen: number,
    buf: ptr,
  ) => number;
  path_open: (
    dirFd: number,
    lookupFlags: number,
    pathPtr: ptr,
    pathLen: number,
    openFlags: number,
    fsRightsBase: bigint,
    fsRightsInheriting: bigint,
    fdFlags: number,
    openedFdPtr: ptr,
  ) => number;
  path_rename: (
    oldFd: number,
    oldPathPtr: ptr,
    oldPathLen: number,
    newFd: number,
    newPathPtr: ptr,
    newPathLen: number,
  ) => number;
  path_create_directory: (fd: number, pathPtr: ptr, pathLen: number) => number;
  path_remove_directory: (fd: number, pathPtr: ptr, pathLen: number) => number;
  path_link: (
    oldFd: number,
    oldFlags: number,
    oldPathPtr: ptr,
    oldPathLen: number,
    newFd: number,
    newPathPtr: ptr,
    newPathLen: number,
  ) => number;
  path_symlink: (
    oldPathPtr: ptr,
    oldPathLen: number,
    newFd: number,
    newPathPtr: ptr,
    newPathLen: number,
  ) => number;
  path_readlink: (
    fd: number,
    pathPtr: ptr,
    pathLen: number,
    bufferPtr: ptr,
    bufferLen: number,
    bufferUsedPtr: ptr,
  ) => number;
  path_unlink_file: (fd: number, pathPtr: ptr, pathLen: number) => number;

  sock_accept: any;
  sock_recv: any;
  sock_send: any;
  sock_shutdown: any;

  proc_raise: any;
  sched_yield: any;
  poll_oneoff: any;
  random_get: (bufPtr: ptr, bufLen: number) => number;
  clock_time_get: (clockId: number, precision: number, time: ptr) => number;
  clock_res_get: (clock_id: number) => number;
  proc_exit: (exitCode: number) => void;
};

type WASIThreadsCallbacks = {
  "thread-spawn": (startArgs: ptr) => number;
}

// The clocks for CPU time start here. They do not count the time in syscalls.
let cpuTimeStart = performance.now();

let started: boolean;
let isTerminated = false;
let mod: string;
let myself: number;
let programArgs: string[];
let env: Record<string, string>;
let memory: WebAssembly.Memory;
let memoryInfo: ModuleMemoryInfo | null;
let threadStartArgs: ptr | undefined = undefined;
let signalState: Int32Array | undefined = undefined;
let instance: WebAssembly.Instance | undefined = undefined;
// Undefined if there is no framebuffer
let framebufferMapping: FramebufferMapping | undefined = undefined;
// Undefined if the browser does not support it
let sharedMemory: SharedMemoryMappings | undefined = undefined;
let inheritedAttachments: Attachment[] = [];
// Shows the kernel that the thread waits, but not in a syscall
let waitState: Int32Array | undefined = undefined;
// Undefined if the program has no shared libraries
let libraries: Library[] | undefined = undefined;
let linker: DynamicLinker | undefined = undefined;
let lazyFunctions: WebAssembly.Module | undefined = undefined;
// Set in a child created by fork: a copy of the memory of the parent and the
// argument of wasi_fork_start
let forkState: { memory: ArrayBuffer; arg: number } | undefined = undefined;

onmessage = async (e) => {
  if (!started) {
    let framebuffer: SharedArrayBuffer | undefined;
    let segments: SharedArrayBuffer | undefined;
    if (e.data[0] === "clock") {
      utils.setClockOrigin(e.data[1]);
    } else if (e.data[0] === "start") {
      started = true;
      [, mod, myself, programArgs, env, memoryInfo, signalState, framebuffer, segments, waitState, libraries] = e.data;
      openFramebuffer(framebuffer);
      openSharedMemory(segments);

      try {
        await start_wasm();
      } catch (err) {
        sendToKernel(["console", `Worker failed: ${err}`]);
      }
    } else if (e.data[0] === "start_thread") {
      started = true;
      [, mod, myself, memory, threadStartArgs, env, memoryInfo, signalState, framebuffer, segments, waitState, libraries, lazyFunctions] = e.data;
      openFramebuffer(framebuffer);
      openSharedMemory(segments);
      await start_wasm();
    } else if (e.data[0] === "start_fork") {
      started = true;
      let parentMemory, arg;
      [, mod, myself, programArgs, env, memoryInfo, signalState, framebuffer, parentMemory, arg, segments, inheritedAttachments, waitState, libraries] = e.data;
      openFramebuffer(framebuffer);
      openSharedMemory(segments);
      forkState = { memory: parentMemory, arg };
      await start_wasm();
    }
  }
};

function openFramebuffer(buffer: SharedArrayBuffer | undefined) {
  if (buffer !== undefined)
    framebufferMapping = new FramebufferMapping(buffer, signalState);
}

function openSharedMemory(buffer: SharedArrayBuffer | undefined) {
  if (buffer !== undefined)
    sharedMemory = new SharedMemoryMappings(buffer, () => memory.buffer);
}

function setWaiting(isWaiting: boolean) {
  if (waitState === undefined) return;
  const since = Atomics.load(waitState, constants.WAIT_STATE_SINCE);
  if (since !== 0)
    Atomics.add(waitState, constants.WAIT_STATE_TIME, utils.elapsedLowerTime(since));
  Atomics.store(
    waitState, constants.WAIT_STATE_SINCE, isWaiting ? utils.lowerTime() : 0
  );
}

function attachInherited() {
  for (const attachment of inheritedAttachments) sharedMemory?.attach(attachment, true);
}

// TODO: add class for msg sent to kernel
function sendToKernel(msg: any, transfer: Transferable[] = []) {
  sharedMemory?.beforeSyscall(msg[0]);
  if (signalState !== undefined && memory !== undefined)
    Atomics.store(
      signalState,
      constants.PROCESS_STATE_MEMORY,
      memory.buffer.byteLength / constants.WASM_PAGE_SIZE,
    );
  // @ts-ignore
  postMessage([myself, ...msg], transfer);
}

function workerConsoleLog(msg: any) {
  sendToKernel(["console", msg]);
}

// Programs can read it with klogctl
function logError(error: any) {
  sendToKernel(["log", `${error}`]);
}

// you can control debug logs dynamically based on DEBUG env variable
function isDebug(): boolean {
  const debug = env["DEBUG"];
  return !!debug && debug !== "0" && debug !== "false";
}

// The browser needs two seconds to stop a worker that waits or computes, and
// until then the worker keeps its thread and memory. The kernel wakes it up, so
// that it stops on its own.
function stopIfTerminated() {
  if (
    signalState === undefined ||
    Atomics.load(signalState, constants.PROCESS_STATE_TERMINATED) === 0
  )
    return;

  isTerminated = true;
  self.close();
  // Programs can catch JavaScript exceptions, but not a trap. The module has one
  // function that executes `unreachable`.
  const trap = new WebAssembly.Module(
    Uint8Array.of(
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0,
      7, 5, 1, 1, 0x66, 0, 0, 10, 5, 1, 3, 0, 0, 11
    )
  );
  (new WebAssembly.Instance(trap).exports["f"] as () => void)();
}

function waitForKernel(lock: Int32Array) {
  const start = performance.now();
  stopIfTerminated();
  if (framebufferMapping?.isMapped) {
    // The last changes have to be visible even if the program waits for a long
    // time, but a copy for each syscall would be too slow
    const { remainingTime } = framebufferMapping;
    if (remainingTime <= 0 || Atomics.wait(lock, 0, -1, remainingTime) === "timed-out")
      framebufferMapping.copy(memory.buffer);
  }
  Atomics.wait(lock, 0, -1);
  cpuTimeStart += performance.now() - start;
  stopIfTerminated();
  sharedMemory?.afterSyscall();
  linker?.synchronize();
}

function doExit(exitCode: number) {
  if (isTerminated) return;
  if (isDebug()) workerConsoleLog("calling close()");
  // There is no memory if the program could not start
  if (memory !== undefined) framebufferMapping?.copy(memory.buffer);
  sendToKernel(["proc_exit", exitCode]);
  // eslint-disable-next-line no-restricted-globals
  self.close();
}

// The longest result has 9 numbers, see `shmctl` in the kernel
const SHARED_MEMORY_RESULT_SIZE = 9 * 4;

const whenceMap: Record<number, number> = {
  0: constants.WASI_WHENCE_CUR,
  1: constants.WASI_WHENCE_END,
  2: constants.WASI_WHENCE_SET,
};

function WASI(snapshot0: boolean = false): WASICallbacks {
  function environ_sizes_get(environCountPtr: ptr, environSizePtr: ptr) {
    if (isDebug()) workerConsoleLog(
      `environ_sizes_get(0x${environCountPtr.toString(
        16,
      )}, 0x${environSizePtr.toString(16)})`,
    );

    const view = new DataView(memory.buffer);

    const environCount = Object.keys(env).length;
    view.setUint32(environCountPtr, environCount, true);

    const environSize = Object.entries(env).reduce(
      (sum, [key, val]) =>
        sum + utils.encodeBytes(`${key}=${val}\0`).byteLength,
      0,
    );
    view.setUint32(environSizePtr, environSize, true);

    return constants.WASI_ESUCCESS;
  }

  function environ_get(environ: ptr, environBuf: ptr) {
    if (isDebug()) workerConsoleLog(
      `environ_get(${environ.toString(16)}, ${environBuf.toString(16)})`,
    );

    const view = new DataView(memory.buffer);
    const view8 = new Uint8Array(memory.buffer);

    Object.entries(env).forEach(([key, val], i) => {
      // set pointer address to beginning of next key value pair
      view.setUint32(environ + i * 4, environBuf, true);
      // write string describing the variable to WASM memory
      const variable = utils.encodeBytes(`${key}=${val}\0`);
      view8.set(variable, environBuf);
      // calculate pointer to next variable
      environBuf += variable.byteLength;
    });

    return constants.WASI_ESUCCESS;
  }

  function args_sizes_get(argc: ptr, argvBufSize: ptr) {
    if (isDebug()) workerConsoleLog(
      `args_sizes_get(${argc.toString(16)}, ${argvBufSize.toString(16)})`,
    );

    const view = new DataView(memory.buffer);

    view.setUint32(argc, programArgs.length, true);
    view.setUint32(
      argvBufSize,
      programArgs.reduce(
        (sum, arg) => sum + utils.encodeBytes(`${arg}\0`).byteLength,
        0,
      ),
      true,
    );

    return constants.WASI_ESUCCESS;
  }

  function args_get(argv: ptr, argvBuf: ptr) {
    if (isDebug()) workerConsoleLog(`args_get(${argv}, 0x${argvBuf.toString(16)})`);

    const view = new DataView(memory.buffer);
    const view8 = new Uint8Array(memory.buffer);

    programArgs.forEach((arg, i) => {
      // set pointer address to beginning of next key value pair
      view.setUint32(argv + i * 4, argvBuf, true);
      // write string describing the argument to WASM memory
      const variable = utils.encodeBytes(`${arg}\0`);
      view8.set(variable, argvBuf);
      // calculate pointer to next variable
      argvBuf += variable.byteLength;
    });

    return constants.WASI_ESUCCESS;
  }

  function fd_fdstat_get(fd: number, buf: ptr) {
    if (isDebug()) workerConsoleLog(`fd_fdstat_get(${fd}, 0x${buf.toString(16)})`);

    const view = new DataView(memory.buffer);

    // lock, filetype, rights base, rights inheriting, fd flags
    const sharedBuffer = new SharedArrayBuffer(4 + 24);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const fileType = new Uint8Array(sharedBuffer, 4, 1);
    const rights_base = new BigUint64Array(sharedBuffer, 8, 1);
    const rights_inheriting = new BigUint64Array(sharedBuffer, 16, 1);
    const fd_flags = new Uint8Array(sharedBuffer, 24, 1);

    sendToKernel(["fd_fdstat_get", { sharedBuffer, fd } as FdFdstatGetArgs]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err !== constants.WASI_ESUCCESS) {
      if (isDebug()) workerConsoleLog(`fd_fdstat_get returned ${err}`);
      return err;
    }

    view.setUint8(buf, fileType[0]);
    view.setUint32(buf + 2, fd_flags[0], true);
    view.setBigUint64(buf + 8, rights_base[0], true);
    view.setBigUint64(buf + 16, rights_inheriting[0], true);

    if (isDebug()) workerConsoleLog(
      `fd_fdstat_get returned ${err} {file_type: ${fileType[0]} file_flags: 0 rights_base: ${rights_base[0]} rights_inheriting: ${rights_inheriting}}`,
    );
    return constants.WASI_ESUCCESS;
  }

  function writeFromBuffers(
    syscall: "fd_write" | "fd_pwrite",
    fd: number,
    iovs: ptr,
    iovsLen: number,
    offset: bigint | undefined,
    nWritten: ptr,
  ): number {
    const view = new DataView(memory.buffer);

    let writeLen = 0;
    // Views of the memory must not be sent to the kernel, it would copy the
    // whole memory of the process with each of them
    const contents: Uint8Array[] = [];

    for (let i = 0; i < iovsLen; i += 1) {
      const ptr_pos = iovs + i * 8;
      const buf = view.getUint32(ptr_pos, true);
      const bufLen = view.getUint32(ptr_pos + 4, true);

      const content = new Uint8Array(memory.buffer, buf, bufLen);
      contents.push(content);

      writeLen += content.byteLength;
    }

    const sharedBuffer = new SharedArrayBuffer(4 + 4 + writeLen); // lock + written + content
    const lck = new Int32Array(sharedBuffer, 0, 1);
    const written = new Int32Array(sharedBuffer, 4, 1);
    lck[0] = -1;

    const writeBuf = new Uint8Array(sharedBuffer, 8, writeLen);
    let copied = 0;
    for (const content of contents) {
      writeBuf.set(content, copied);
      copied += content.byteLength;
    }

    sendToKernel([
      syscall,
      { sharedBuffer, fd, size: writeLen, offset } as FdWriteArgs,
    ]);

    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err === 0) {
      if (isDebug()) workerConsoleLog(`${syscall} written ${written} bytes.`);
      view.setUint32(nWritten, written[0], true);
    } else {
      if (isDebug()) workerConsoleLog(`${syscall} returned ${err}.`);
    }
    return err;
  }

  function fd_write(fd: number, iovs: ptr, iovsLen: number, nWritten: ptr) {
    if (isDebug()) workerConsoleLog(`fd_write(${fd}, ${iovs}, ${iovsLen}, ${nWritten})`);

    return writeFromBuffers("fd_write", fd, iovs, iovsLen, undefined, nWritten);
  }

  function fd_pwrite(
    fd: number,
    iovs: ptr,
    iovsLen: number,
    offset: bigint,
    nWritten: ptr,
  ) {
    if (isDebug()) workerConsoleLog(
      `fd_pwrite(${fd}, ${iovs}, ${iovsLen}, ${offset}, ${nWritten})`,
    );

    return writeFromBuffers("fd_pwrite", fd, iovs, iovsLen, offset, nWritten);
  }

  function proc_exit(exitCode: number) {
    if (isDebug()) workerConsoleLog(`proc_exit(${exitCode})`);
    doExit(exitCode);
  }

  function random_get(bufPtr: ptr, bufLen: number) {
    if (isDebug()) workerConsoleLog(`random_get(${bufPtr}, ${bufLen})`);
    const view8 = new Uint8Array(memory.buffer);
    const numbers = new Uint8Array(bufLen);
    crypto.getRandomValues(numbers);
    view8.set(numbers, bufPtr);
    return constants.WASI_ESUCCESS;
  }

  function clock_res_get(_clock_id: number) {
    return placeholder();
  }

  function clock_time_get(clockId: number, precision: number, time: ptr) {
    if (isDebug()) workerConsoleLog(`clock_time_get(${clockId}, ${precision}, ${time})`);
    const view = new DataView(memory.buffer);

    // Programs look at the time while they wait for a change
    sharedMemory?.duringComputation();
    view.setBigUint64(time, utils.now(clockId, utils.msToNs(cpuTimeStart)), true);
    return constants.WASI_ESUCCESS;
  }

  function fd_close(fd: number) {
    if (isDebug()) workerConsoleLog(`fd_close(${fd})`);

    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    sendToKernel(["fd_close", { sharedBuffer, fd } as FdCloseArgs]);
    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  function fd_filestat_get(fd: number, buf: ptr) {
    if (isDebug()) workerConsoleLog(`fd_filestat_get(${fd}, 0x${buf.toString(16)})`);

    const view = new DataView(memory.buffer);

    const sharedBuffer = new SharedArrayBuffer(4 + 64); // lock, stat buffer
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const statBuf = new DataView(sharedBuffer, 4);

    sendToKernel(["fd_filestat_get", { sharedBuffer, fd } as FilestatGetArgs]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err !== constants.WASI_ESUCCESS) {
      if (isDebug()) workerConsoleLog(`fd_filestat_get returned ${err}`);
      return err;
    }

    const dev = statBuf.getBigUint64(0, true);
    const ino = statBuf.getBigUint64(8, true);
    const fileType = statBuf.getUint8(16);
    const nlink = statBuf.getBigUint64(24, true);
    const size = statBuf.getBigUint64(32, true);
    const atim = statBuf.getBigUint64(40, true);
    const mtim = statBuf.getBigUint64(48, true);
    const ctim = statBuf.getBigUint64(56, true);
    if (snapshot0) {
      // in snapshot0, filetype padding is 3 bytes and nlink is u32 instead of u64
      view.setBigUint64(buf, dev, true);
      view.setBigUint64(buf + 8, ino, true);
      view.setUint8(buf + 16, fileType);
      view.setUint32(buf + 20, Number(nlink), true);
      view.setBigUint64(buf + 24, size, true);
      view.setBigUint64(buf + 32, atim, true);
      view.setBigUint64(buf + 40, mtim, true);
      view.setBigUint64(buf + 48, ctim, true);
    } else {
      view.setBigUint64(buf, dev, true);
      view.setBigUint64(buf + 8, ino, true);
      view.setUint8(buf + 16, fileType);
      view.setBigUint64(buf + 24, nlink, true);
      view.setBigUint64(buf + 32, size, true);
      view.setBigUint64(buf + 40, atim, true);
      view.setBigUint64(buf + 48, mtim, true);
      view.setBigUint64(buf + 56, ctim, true);
    }
    if (isDebug()) workerConsoleLog(
      `fd_filestat_get returned ${err} {dev: ${dev} ino: ${ino} fileType: ${fileType} nlink: ${nlink} size: ${size} atim: ${atim} mtim: ${mtim} ctim: ${ctim}}`,
    );

    return constants.WASI_ESUCCESS;
  }

  // Read to multiple buffers with a single syscall. A separate syscall for each
  // buffer is not only slower, it could also block after some data was read.
  function readToBuffers(
    syscall: "fd_read" | "fd_pread",
    fd: number,
    iovs: ptr,
    iovsLen: number,
    offset: bigint | undefined,
    nRead: ptr,
  ): number {
    const view = new DataView(memory.buffer);

    let len = 0;
    for (let i = 0; i < iovsLen; i += 1)
      len += view.getUint32(iovs + 8 * i + 4, true);

    const sharedBuffer = new SharedArrayBuffer(4 + 4 + len); // lock, read length, read buffer
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const readLen = new Int32Array(sharedBuffer, 4, 1);

    sendToKernel([syscall, { sharedBuffer, fd, len, offset } as FdReadArgs]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    const view8 = new Uint8Array(memory.buffer);
    const read = readLen[0];
    let copied = 0;
    for (let i = 0; i < iovsLen && copied < read; i += 1) {
      const addr = view.getUint32(iovs + 8 * i, true);
      const size = Math.min(
        view.getUint32(iovs + 8 * i + 4, true),
        read - copied,
      );
      view8.set(new Uint8Array(sharedBuffer, 8 + copied, size), addr);
      copied += size;
    }

    if (fd > 2) if (isDebug()) workerConsoleLog(`${syscall} read ${read} bytes.`);
    view.setUint32(nRead, read, true);

    return constants.WASI_ESUCCESS;
  }

  function fd_read(fd: number, iovs: ptr, iovsLen: number, nRead: ptr) {
    if (isDebug()) workerConsoleLog(`fd_read(${fd}, ${iovs}, ${iovsLen}, ${nRead})`);

    return readToBuffers("fd_read", fd, iovs, iovsLen, undefined, nRead);
  }

  function fd_pread(
    fd: number,
    iovs: ptr,
    iovsLen: number,
    offset: bigint,
    nRead: ptr,
  ) {
    if (fd > 2)
      if (isDebug()) workerConsoleLog(`fd_pread(${fd}, ${iovs}, ${iovsLen}, ${nRead})`);

    return readToBuffers("fd_pread", fd, iovs, iovsLen, offset, nRead);
  }

  function fd_readdir(
    fd: number,
    buf: ptr,
    bufLen: number,
    cookie: bigint,
    bufUsedPtr: ptr,
  ) {
    if (isDebug()) workerConsoleLog(
      `fd_readdir(${fd}, ${buf}, ${bufLen}, ${cookie}, ${bufUsedPtr})`,
    );

    const view = new DataView(memory.buffer);
    const view8 = new Uint8Array(memory.buffer);

    const sharedBuffer = new SharedArrayBuffer(4 + 4 + bufLen); // lock, buf_used, buf
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const bufUsed = new Uint32Array(sharedBuffer, 4, 1);
    const dataBuffer = new Uint8Array(sharedBuffer, 8);

    sendToKernel([
      "fd_readdir",
      { sharedBuffer, fd, cookie, bufLen } as FdReaddirArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    view8.set(dataBuffer, buf);
    view.setUint32(bufUsedPtr, bufUsed[0], true);

    return constants.WASI_ESUCCESS;
  }

  function fd_seek(fd: number, offset: BigInt, whence: number, newOffset: ptr) {
    if (isDebug()) workerConsoleLog(`fd_seek(${fd}, ${offset}, ${whence}, ${newOffset})`);
    const view = new DataView(memory.buffer);

    const sharedBuffer = new SharedArrayBuffer(4 + 4 + 8); // lock, _padding, file_pos
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const file_pos = new BigUint64Array(sharedBuffer, 8, 1);
    const whence_ = snapshot0 ? whenceMap[whence] : whence;

    sendToKernel([
      "fd_seek",
      { sharedBuffer, fd, offset, whence: whence_ } as FdSeekArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`fd_seek returned ${err}, file_pos = ${file_pos[0]}`);
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    view.setBigUint64(newOffset, file_pos[0], true);
    return constants.WASI_ESUCCESS;
  }

  function path_create_directory(fd: number, pathPtr: ptr, pathLen: number) {
    const view8 = new Uint8Array(memory.buffer);

    const path = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );

    if (isDebug()) workerConsoleLog(
      `path_create_directory(${fd}, ${path}, ${pathLen}) [path=${path}]`,
    );

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "path_create_directory",
      { sharedBuffer, fd, path } as PathCreateDirectoryArgs,
    ]);
    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  function path_filestat_get(
    fd: number,
    lookupFlags: LookupFlags,
    pathPtr: ptr,
    pathLen: number,
    buf: ptr,
  ) {
    const view = new DataView(memory.buffer);
    const view8 = new Uint8Array(memory.buffer);

    const path = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );

    if (isDebug()) workerConsoleLog(
      `path_filestat_get(${fd}, ${lookupFlags}, ${path}, ${pathLen}, 0x${buf.toString(
        16,
      )}) [path=${path}]`,
    );

    const sharedBuffer = new SharedArrayBuffer(4 + 64); // lock, stat buffer
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const statBuf = new DataView(sharedBuffer, 4);

    sendToKernel([
      "path_filestat_get",
      { sharedBuffer, fd, path, lookupFlags } as FilestatGetArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`path_filestat_get returned ${err}`);
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    const dev = statBuf.getBigUint64(0, true);
    const ino = statBuf.getBigUint64(8, true);
    const fileType = statBuf.getUint8(16);
    const nlink = statBuf.getBigUint64(24, true);
    const size = statBuf.getBigUint64(32, true);
    const atim = statBuf.getBigUint64(40, true);
    const mtim = statBuf.getBigUint64(48, true);
    const ctim = statBuf.getBigUint64(56, true);

    if (snapshot0) {
      view.setBigUint64(buf, dev, true);
      view.setBigUint64(buf + 8, ino, true);
      view.setUint8(buf + 16, fileType);
      view.setUint32(buf + 20, Number(nlink), true);
      view.setBigUint64(buf + 24, size, true);
      view.setBigUint64(buf + 32, atim, true);
      view.setBigUint64(buf + 40, mtim, true);
      view.setBigUint64(buf + 48, ctim, true);
    } else {
      view.setBigUint64(buf, dev, true);
      view.setBigUint64(buf + 8, ino, true);
      view.setUint8(buf + 16, fileType);
      view.setBigUint64(buf + 24, nlink, true);
      view.setBigUint64(buf + 32, size, true);
      view.setBigUint64(buf + 40, atim, true);
      view.setBigUint64(buf + 48, mtim, true);
      view.setBigUint64(buf + 56, ctim, true);
    }
    return constants.WASI_ESUCCESS;
  }

  function path_open(
    dirFd: number,
    lookupFlags: number,
    pathPtr: ptr,
    pathLen: number,
    openFlags: number,
    fsRightsBase: bigint,
    fsRightsInheriting: bigint,
    fdFlags: number,
    openedFdPtr: ptr,
  ) {
    const view = new DataView(memory.buffer);
    const view8 = new Uint8Array(memory.buffer);

    const path = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );

    if (isDebug()) workerConsoleLog(
      `path_open(dirFd=${dirFd}, lookupFlags=${lookupFlags}, pathPtr=0x${pathPtr.toString(
        16,
      )}, pathLen=${pathLen}, openFlags=${openFlags}, fsRightsBase=${fsRightsBase}, fsRightsInheriting=${fsRightsInheriting}, fdFlags=${fdFlags}, openedFdPtr=0x${openedFdPtr.toString(
        16,
      )}) [path=${path}]`,
    );

    const sharedBuffer = new SharedArrayBuffer(4 + 4); // lock, opened fd
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const opened_fd = new Int32Array(sharedBuffer, 4, 1);
    sendToKernel([
      "path_open",
      {
        sharedBuffer,
        dirFd,
        path,
        lookupFlags,
        openFlags,
        fsRightsBase,
        fsRightsInheriting,
        fdFlags,
      } as PathOpenArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`path_open returned ${err}`);
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    view.setUint32(openedFdPtr, opened_fd[0], true);
    return constants.WASI_ESUCCESS;
  }

  // used solely in path_readlink
  function specialParse(
    syscallDataJson: string,
    outputBuffer: Uint8Array,
  ): {
    exitStatus: number;
    outputSize: number;
  } {
    const {
      command,
      buf_len,
      buf_ptr,
    }: {
      command: string;
      buf_len: number;
      buf_ptr: number;
    } = JSON.parse(syscallDataJson);
    const json = new TextDecoder().decode(
      new Uint8Array(memory.buffer, buf_ptr, buf_len).slice(0),
    );
    switch (command) {
      case "spawn": {
        // wasi_ext_lib::spawn needs: int process_exit_status, int child_pid
        if (outputBuffer.byteLength < 8) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        // lock + child PID
        const sharedBuffer = new SharedArrayBuffer(4 + 4);

        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;
        const {
          path,
          args,
          extended_env,
          redirects_ptr,
          n_redirects,
          background,
          argv0,
          clear_env,
          ignored_signals,
          exec,
          pgid,
          foreground,
          session,
        }: {
          path: string;
          args: string[];
          extended_env: Record<string, string>;
          background: boolean;
          redirects_ptr: number;
          n_redirects: number;
          // Optional, first argument of the program
          argv0?: string;
          // Optional, do not inherit the environment, use only extended_env
          clear_env?: boolean;
          // Optional, inherited by default
          ignored_signals?: number;
          // Optional, replace the calling process, it can't be set with background
          exec?: boolean;
          // Optional, only with background. Process group of the program, 0 is
          // a new one, and if it should become the foreground group.
          pgid?: number;
          foreground?: boolean;
          // Optional, only with background, start the program in a new session
          session?: boolean;
        } = JSON.parse(json);
        if (isDebug()) workerConsoleLog(
          `${path} ${args} ${extended_env} ${background} ${redirects_ptr}, ${n_redirects}`,
        );

        const view = new DataView(memory.buffer);
        let redirects: Redirect[] = [];
        let redirectsPtr = redirects_ptr;

        for (let i = 0; i < n_redirects; i++) {
          const data_ptr = redirectsPtr;
          const fd_dst = view.getUint32(redirectsPtr + 8, true);
          const type = view.getUint32(redirectsPtr + 8 + 4, true);

          // 8 data bytes, 4 fd_dst bytes, 4 type bytes, 0 bytes of padding
          redirectsPtr += 8 + 4 + 4;

          let redirect = {
            type,
            fd_dst,
            path: undefined,
            fd_src: undefined,
          } as Redirect;

          switch (type) {
            case constants.WASI_EXT_REDIRECT_TYPE_READ:
            case constants.WASI_EXT_REDIRECT_TYPE_WRITE:
            case constants.WASI_EXT_REDIRECT_TYPE_APPEND:
            case constants.WASI_EXT_REDIRECT_TYPE_READWRITE: {
              let path_ptr = view.getUint32(data_ptr, true);
              let path_len = view.getUint32(data_ptr + 4, true);
              let path = new TextDecoder().decode(
                new Uint8Array(memory.buffer, path_ptr, path_len).slice(0),
              );

              redirect.path = path;
              break;
            }
            case constants.WASI_EXT_REDIRECT_TYPE_PIPEIN:
            case constants.WASI_EXT_REDIRECT_TYPE_PIPEOUT:
            case constants.WASI_EXT_REDIRECT_TYPE_DUPLICATE: {
              let fd_src = view.getUint32(data_ptr, true);

              redirect.fd_src = fd_src;
              break;
            }
            case constants.WASI_EXT_REDIRECT_TYPE_CLOSE: {
              // just skip
              break;
            }
            default: {
              if (isDebug()) workerConsoleLog(`Spawn: redirect type ${type} not found.`);
              return {
                exitStatus: constants.WASI_EINVAL,
                outputSize: 0,
              };
            }
          }
          redirects.push(redirect);
          if (isDebug()) workerConsoleLog(
            `Redirect[${i}] = type: ${redirect.type}, fd_dst: ${redirect.fd_dst}, path: ${redirect.path}, fd_src: ${redirect.fd_src}`,
          );
        }

        sendToKernel([
          "spawn",
          {
            path,
            args,
            env: clear_env ? extended_env : { ...env, ...extended_env },
            sharedBuffer,
            background,
            redirects: redirects,
            argv0,
            ignoredSignals: ignored_signals,
            exec,
            pgid,
            foreground,
            session,
          } as SpawnArgs,
        ]);

        // wait for child process to finish
        waitForKernel(lck);
        const err = Atomics.load(lck, 0);
        const childPID = new Int32Array(sharedBuffer, 4, 1);
        const userBuffer = new Uint32Array(2);

        let exitStatus = constants.EXIT_SUCCESS;
        userBuffer[0] = constants.EXIT_SUCCESS;
        userBuffer[1] = Atomics.load(childPID, 0);

        if (err !== constants.WASI_ESUCCESS) {
          if (isDebug()) workerConsoleLog(`error: spawned process returned ${err}`);
          if (err === constants.WASI_ENOEXEC) {
            // If the program can't be executed, return additional output message
            userBuffer[0] = constants.WASI_ENOEXEC;
            exitStatus = constants.EXIT_FAILURE;
          } else {
            exitStatus = err;
          }
        }

        let byteResult = new Uint8Array(userBuffer.buffer, 0, 8);
        outputBuffer.set(byteResult, 0);

        return {
          exitStatus: exitStatus,
          outputSize: 8,
        };
      }

      case "chdir": {
        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        const { dir }: { dir: string } = JSON.parse(json);
        if (isDebug()) workerConsoleLog(`chdir(${dir})`);

        sendToKernel(["chdir", { dir, sharedBuffer } as ChdirArgs]);

        waitForKernel(lck);

        const err = Atomics.load(lck, 0);
        if (isDebug()) workerConsoleLog(`chdir returned ${err}`);

        return {
          exitStatus: err,
          outputSize: 0,
        };
      }

      case "getcwd": {
        const { buf_len: bufLen }: { buf_len: number } = JSON.parse(json);
        if (isDebug()) workerConsoleLog(`getcwd(${bufLen})`);

        const sharedBuffer = new SharedArrayBuffer(4 + 4 + bufLen);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        const cwd_len = new Uint32Array(sharedBuffer, 4, 1);
        const cwd_buf = new Uint8Array(sharedBuffer, 8, bufLen);
        lck[0] = -1;

        sendToKernel([
          "getcwd",
          { bufLen, sharedBuffer } as GetCwdArgs,
        ]);
        waitForKernel(lck);
        const err = Atomics.load(lck, 0);

        const output =
          err === constants.EXIT_SUCCESS
            ? new TextDecoder().decode(cwd_buf.slice(0, cwd_len[0]))
            : undefined;
        if (isDebug()) workerConsoleLog(`getcwd returned ${output}`);

        // Check user buffer size is enough
        if (outputBuffer.byteLength <= cwd_len[0]) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        outputBuffer.set(cwd_buf.slice(0, cwd_len[0]), 0);
        outputBuffer.set([0], cwd_len[0]);

        return {
          exitStatus: err,
          outputSize: cwd_len[0],
        };
      }

      case "set_env": {
        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        const { key, value }: { key: string; value: string } = JSON.parse(json);
        if (isDebug()) workerConsoleLog(`set_env(${key}, ${value})`);
        sendToKernel(["set_env", { key, value, sharedBuffer } as SetEnvArgs]);
        waitForKernel(lck);
        const err = Atomics.load(lck, 0);

        if (err === constants.WASI_ESUCCESS) {
          if (value === undefined) {
            delete env[key];
          } else {
            env[key] = value;
          }
        }

        return {
          exitStatus: constants.EXIT_SUCCESS,
          outputSize: 0,
        };
      }
      // TODO: rework this, linux uses "stty -echo"/"stty echo"
      //  (https://www.thegeeksearch.com/how-to-disable-enable-echo-of-keys-commands-typed-in-linux-shell/)
      case "set_echo": {
        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        const { echo }: { echo: string } = JSON.parse(json);

        if (isDebug()) workerConsoleLog(`set_echo(${echo})`);

        sendToKernel([
          "set_echo",
          { shouldEcho: echo, sharedBuffer } as SetEchoArgs,
        ]);
        waitForKernel(lck);

        return {
          exitStatus: constants.EXIT_SUCCESS,
          outputSize: 0,
        };
      }
      case "isatty": {
        // wasi_ext_lib::isatty needs: int
        if (outputBuffer.byteLength < 4) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const sharedBuffer = new SharedArrayBuffer(8);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        const { fd }: { fd: number } = JSON.parse(json);

        if (isDebug()) workerConsoleLog(`isatty(${fd})`);

        sendToKernel(["isatty", { sharedBuffer, fd } as IsAttyArgs]);
        waitForKernel(lck);

        let err = Atomics.load(lck, 0);
        const isattyPtr = new Uint8Array(sharedBuffer, 4, 4);
        outputBuffer.set(isattyPtr.slice(0, 4), 0);

        return {
          exitStatus: err,
          outputSize: 4,
        };
      }
      case "getpid": {
        // wasi_ext_lib::getpid needs: int pid
        if (outputBuffer.byteLength < 4) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const sharedBuffer = new SharedArrayBuffer(8);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        const pidPtr = new Int32Array(sharedBuffer, 4, 1);

        lck[0] = -1;
        pidPtr[0] = -1;

        if (isDebug()) workerConsoleLog(`getpid()`);

        sendToKernel(["getpid", { sharedBuffer } as GetPidArgs]);
        waitForKernel(lck);

        const pidArray = new Uint8Array(sharedBuffer, 4, 4);
        outputBuffer.set(pidArray, 0);

        return {
          exitStatus: constants.EXIT_SUCCESS,
          outputSize: 4,
        };
      }
      case "event_source_fd": {
        // wasi_ext_lib::event_source_fd needs: int fd
        if (outputBuffer.byteLength < 4) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { event_mask: eventMask }: { event_mask: EventType } =
          JSON.parse(json);
        const sharedBuffer = new SharedArrayBuffer(4 + 4);
        const lck = new Int32Array(sharedBuffer, 0, 1);

        if (isDebug()) workerConsoleLog(`event_source_fd(${eventMask})`);

        if (
          eventMask === constants.WASI_EXT_EVENT_NONE ||
          eventMask >= 1 << constants.WASI_EXT_EVENTS_NUM
        ) {
          return {
            exitStatus: constants.WASI_EINVAL,
            outputSize: 0,
          };
        }

        lck[0] = -1;

        sendToKernel([
          "event_source_fd",
          { sharedBuffer, eventMask } as EventSourceArgs,
        ]);
        waitForKernel(lck);

        let returnCode = Atomics.load(lck, 0);
        const fileDescriptor = new Uint8Array(sharedBuffer, 4, 4);
        outputBuffer.set(fileDescriptor, 0);

        return {
          exitStatus: returnCode,
          outputSize: 4,
        };
      }
      case "attach_sigint": {
        const { event_source_fd: fd }: { event_source_fd: number } =
          JSON.parse(json);

        // lock + event source file descriptor
        const sharedBuffer = new SharedArrayBuffer(4 + 4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`attach_sigint(${fd})`);

        sendToKernel([
          "attach_sigint",
          { sharedBuffer, fd } as AttachSigIntArgs,
        ]);
        waitForKernel(lck);

        let returnCode = Atomics.load(lck, 0);
        return {
          exitStatus: returnCode,
          outputSize: 0,
        };
      }
      case "clean_inodes": {
        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        if (isDebug()) workerConsoleLog("clean_inodes()");
        lck[0] = -1;
        sendToKernel(["clean_inodes", { sharedBuffer } as CleanInodesArgs]);
        waitForKernel(lck);
        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: 0,
        };
      }
      case "kill": {
        const {
          process_id: processId,
          signal: signalNumber,
        }: { process_id: number; signal: number } = JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`kill(${processId}, ${signalNumber})`);

        sendToKernel([
          "kill",
          { sharedBuffer, processId, signalNumber } as KillArgs,
        ]);
        waitForKernel(lck);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: 0,
        };
      }
      case "signal_actions": {
        // Sets masks of caught and ignored signals if they are present and
        // returns the previous ones: uint32 caught, uint32 ignored
        const outputSize = 8;
        if (outputBuffer.byteLength < outputSize) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { caught, ignored }: { caught?: number; ignored?: number } =
          JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4 + outputSize);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`signal_actions(${caught}, ${ignored})`);

        sendToKernel([
          "signal_actions",
          { sharedBuffer, caught, ignored } as SignalActionsArgs,
        ]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, outputSize), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize,
        };
      }
      // Before and after the thread waits for a lock
      case "thread_wait":
      case "thread_continue": {
        setWaiting(command === "thread_wait");
        if (command === "thread_continue") linker?.synchronize();
        return { exitStatus: constants.WASI_ESUCCESS, outputSize: 0 };
      }
      case "take_signals": {
        // Returns the mask of pending signals and clears it: uint32 pending
        const outputSize = 4;
        if (outputBuffer.byteLength < outputSize) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { wait }: { wait: boolean } = JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4 + outputSize);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`take_signals(${wait})`);

        sendToKernel(["take_signals", { sharedBuffer, wait } as TakeSignalsArgs]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, outputSize), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize,
        };
      }
      case "set_timer": {
        // Arms the timer that sends SIGALRM if `value` is present and returns
        // the previous state in milliseconds: uint32 value, uint32 interval
        const outputSize = 8;
        if (outputBuffer.byteLength < outputSize) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { value, interval }: { value?: number; interval?: number } =
          JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4 + outputSize);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`set_timer(${value}, ${interval})`);

        sendToKernel([
          "set_timer",
          { sharedBuffer, value, interval } as SetTimerArgs,
        ]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, outputSize), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize,
        };
      }
      case "setpgid": {
        const { pid, pgid }: { pid: number; pgid: number } = JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`setpgid(${pid}, ${pgid})`);

        sendToKernel(["setpgid", { sharedBuffer, pid, pgid } as SetpgidArgs]);
        waitForKernel(lck);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: 0,
        };
      }
      case "shmget":
      case "shmctl":
      case "shmat":
      case "shmdt": {
        const args = JSON.parse(json);
        // Only the thread that attached a segment can detach it
        if (command === "shmdt" && !sharedMemory?.isAttached(args.address))
          return { exitStatus: constants.WASI_EINVAL, outputSize: 0 };

        const sharedBuffer = new SharedArrayBuffer(4 + SHARED_MEMORY_RESULT_SIZE);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`${command}(${json})`);

        sendToKernel([command, { sharedBuffer, ...args }]);
        waitForKernel(lck);

        const exitStatus = Atomics.load(lck, 0);
        if (exitStatus !== constants.WASI_ESUCCESS) return { exitStatus, outputSize: 0 };

        if (command === "shmat") {
          const [offset, size] = new Int32Array(sharedBuffer, 4, 2);
          const { address, isReadOnly } = args;
          sharedMemory.attach({ address, offset, size, isReadOnly });
        } else if (command === "shmdt") sharedMemory.detach(args.address);

        const outputSize = Math.min(outputBuffer.byteLength, SHARED_MEMORY_RESULT_SIZE);
        outputBuffer.set(new Uint8Array(sharedBuffer, 4, outputSize), 0);
        return { exitStatus, outputSize };
      }
      case "framebuffer_map":
      case "framebuffer_unmap":
      case "framebuffer_copy": {
        let exitStatus = constants.WASI_ESUCCESS;
        if (framebufferMapping === undefined) exitStatus = constants.WASI_ENODEV;
        else if (command === "framebuffer_map") {
          const { address, length } = JSON.parse(json);
          exitStatus = framebufferMapping.map(memory.buffer, address >>> 0, length);
        } else if (command === "framebuffer_unmap")
          framebufferMapping.unmap(memory.buffer);
        else framebufferMapping.copy(memory.buffer);

        return { exitStatus, outputSize: 0 };
      }
      case "fork": {
        // `fork` needs: int pid
        if (outputBuffer.byteLength < 4) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }
        // The child can not return from this function, because its stack is
        // empty. It starts in an exported function instead.
        if (!instance?.exports["wasi_fork_start"]) {
          return {
            exitStatus: constants.WASI_ENOTSUP,
            outputSize: 0,
          };
        }

        const { arg }: { arg: number } = JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4 + 4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`fork(${arg})`);

        // The buffer of the copy is never shared
        const copy = new Uint8Array(memory.buffer).slice().buffer;
        sendToKernel(
          ["fork", { sharedBuffer, memory: copy, arg } as ForkArgs],
          [copy]
        );
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, 4), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: 4,
        };
      }
      case "setsid": {
        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog("setsid()");

        sendToKernel(["setsid", { sharedBuffer } as SetsidArgs]);
        waitForKernel(lck);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: 0,
        };
      }
      case "klogctl": {
        // klogctl needs: int length, char text[size]
        const { type, size }: { type: number; size: number } = JSON.parse(json);
        if (outputBuffer.byteLength < 4 + size)
          return { exitStatus: constants.WASI_ENOBUFS, outputSize: 0 };

        const sharedBuffer = new SharedArrayBuffer(4 + 4 + size);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`klogctl(${type}, ${size})`);

        sendToKernel(["klogctl", { sharedBuffer, type, size } as KlogctlArgs]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4), 0);
        return { exitStatus: Atomics.load(lck, 0), outputSize: 4 + size };
      }
      case "getpgid": {
        // wasi_ext_lib::getpgid needs: int pgid
        if (outputBuffer.byteLength < 4) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { pid }: { pid: number } = JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(8);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`getpgid(${pid})`);

        sendToKernel(["getpgid", { sharedBuffer, pid } as GetpgidArgs]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, 4), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: 4,
        };
      }
      case "waitpid": {
        // wasi_ext_lib::waitpid needs: int pid, int exit_code, int signal
        // Programs that wait also for stopped and continued children need one
        // more field: int state, `signal` is the one that stopped the child
        const outputSize = outputBuffer.byteLength < 16 ? 12 : 16;
        if (outputBuffer.byteLength < outputSize) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { pid, options }: { pid: number; options: number } =
          JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(4 + 16);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`waitpid(${pid}, ${options})`);

        sendToKernel([
          "waitpid",
          { sharedBuffer, pid, options } as WaitpidArgs,
        ]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, outputSize), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize,
        };
      }
      case "ioctl": {
        const {
          fd,
          cmd,
        }: {
          fd: number;
          cmd: number;
        } = JSON.parse(json);
        const { size, rw, func, driver } = utils.decodeIoctlRequest(BigInt(cmd));

        // lock + arg buffer size used + arg buffer
        const sharedBuffer = new SharedArrayBuffer(4 + size);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        const sharedArgBuffer = new Uint8Array(sharedBuffer, 4, size);

        if (isDebug()) workerConsoleLog(`ioctl(${fd}, ${cmd})`);

        lck[0] = -1;
        if (rw === utils.ioc.IOWR || rw === utils.ioc.IOW)
          sharedArgBuffer.set(outputBuffer); // in this case it is either input or output buffer

        sendToKernel([
          "ioctl",
          { sharedBuffer, fd, command: func, type: driver } as IoctlArgs,
        ]);

        waitForKernel(lck);
        let len = 0;
        if (rw === utils.ioc.IOWR || rw === utils.ioc.IOR) {
          outputBuffer.set(sharedArgBuffer);
          len = size;
        }

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: len,
        };
      }
      case "mount": {
        const {
          source_fd,
          source,
          source_len,
          target_fd,
          target,
          target_len,
          filesystemtype,
          filesystemtype_len,
          mountflags,
          data,
          data_len,
        }: {
          source_fd: number;
          source: ptr;
          source_len: number;
          target_fd: number;
          target: ptr;
          target_len: number;
          filesystemtype: ptr;
          filesystemtype_len: number;
          mountflags: bigint;
          data: ptr;
          data_len: number;
        } = JSON.parse(json);

        const view8 = new Uint8Array(memory.buffer);

        const sourcePath = new TextDecoder().decode(
          view8.slice(source, source + source_len),
        );
        const targetPath = new TextDecoder().decode(
          view8.slice(target, target + target_len),
        );
        const filesystemType = new TextDecoder().decode(
          view8.slice(filesystemtype, filesystemtype + filesystemtype_len),
        );
        const data_ = new TextDecoder().decode(
          view8.slice(data, data + data_len),
        );

        if (isDebug()) workerConsoleLog(
          `mount(${source_fd}, "${sourcePath}", ${source_len}, ${target_fd}, "${targetPath}", ${target_len}, "${filesystemType}", ${filesystemtype_len}, ${mountflags}, "${data_}", ${data_len})`,
        );

        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;
        sendToKernel([
          "mount",
          {
            sharedBuffer,
            sourceFd: source_fd,
            sourcePath,
            targetFd: target_fd,
            targetPath,
            filesystemType,
            mountFlags: mountflags,
            data: data_,
          } as MountArgs,
        ]);

        waitForKernel(lck);
        const exitStatus = Atomics.load(lck, 0);

        if (isDebug()) workerConsoleLog(`mount returned ${exitStatus}`);

        return {
          exitStatus,
          outputSize: 0,
        };
      }
      case "umount": {
        const {
          path,
          path_len,
        }: {
          path: ptr;
          path_len: number;
        } = JSON.parse(json);

        const view8 = new Uint8Array(memory.buffer);

        const path_ = new TextDecoder().decode(
          view8.slice(path, path + path_len),
        );

        if (isDebug()) workerConsoleLog(`umount("${path_}", ${path_len}`);

        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        sendToKernel([
          "umount",
          {
            path: path_,
            sharedBuffer,
          } as UmountArgs,
        ]);

        waitForKernel(lck);
        const exitStatus = Atomics.load(lck, 0);

        if (isDebug()) workerConsoleLog(`umount returned ${exitStatus}`);

        return {
          exitStatus,
          outputSize: 0,
        };
      }
      case "socket": {
        const args: Omit<SocketArgs, "sharedBuffer"> = JSON.parse(json);
        const size = outputBuffer.byteLength & ~3;

        if (isDebug()) workerConsoleLog(`socket(${json})`);

        const sharedBuffer = new SharedArrayBuffer(4 + size);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        sendToKernel(["socket", { ...args, sharedBuffer } as SocketArgs]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, size), 0);
        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize: size,
        };
      }
      case "inotify": {
        const args: Omit<InotifyArgs, "sharedBuffer"> = JSON.parse(json);
        if (isDebug()) workerConsoleLog(`inotify(${json})`);

        const sharedBuffer = new SharedArrayBuffer(8);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        sendToKernel(["inotify", { ...args, sharedBuffer } as InotifyArgs]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 4, 4), 0);
        return { exitStatus: Atomics.load(lck, 0), outputSize: 4 };
      }
      case "mknod": {
        const {
          path,
          dev,
        }: {
          path: string;
          dev: number;
        } = JSON.parse(json);

        if (isDebug()) workerConsoleLog(`mknod("${path}", ${dev})`);

        const sharedBuffer = new SharedArrayBuffer(4);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        sendToKernel([
          "mknod",
          {
            sharedBuffer,
            path,
            dev,
          } as MknodArgs,
        ]);

        waitForKernel(lck);
        const exitStatus = Atomics.load(lck, 0);

        if (isDebug()) workerConsoleLog(`mknod returned ${exitStatus}`);
        return {
          exitStatus,
          outputSize: 0,
        };
      }
      case "statfs": {
        // Size of the filesystem that contains an absolute path, in bytes:
        // uint64 total, uint64 free
        const outputSize = 16;
        if (outputBuffer.byteLength < outputSize) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        const { path }: { path: string } = JSON.parse(json);

        const sharedBuffer = new SharedArrayBuffer(8 + outputSize);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        lck[0] = -1;

        if (isDebug()) workerConsoleLog(`statfs(${path})`);

        sendToKernel(["statfs", { sharedBuffer, path } as StatfsArgs]);
        waitForKernel(lck);

        outputBuffer.set(new Uint8Array(sharedBuffer, 8, outputSize), 0);

        return {
          exitStatus: Atomics.load(lck, 0),
          outputSize,
        };
      }
      case "uname": {
        const { buf_len, name_type }: { buf_len: number; name_type: number } =
          JSON.parse(json);
        if (isDebug()) workerConsoleLog(`uname(${buf_len})`);

        const sharedBuffer = new SharedArrayBuffer(4 + 4 + buf_len);
        const lck = new Int32Array(sharedBuffer, 0, 1);
        const nameLen = new Uint32Array(sharedBuffer, 4, 1);
        const nameBuf = new Uint8Array(sharedBuffer, 8, buf_len);
        lck[0] = -1;

        sendToKernel([
          "uname",
          { sharedBuffer, bufLen: buf_len, nameType: name_type } as UnameArgs,
        ]);
        waitForKernel(lck);
        const err = Atomics.load(lck, 0);

        const output =
          err === constants.EXIT_SUCCESS
            ? new TextDecoder().decode(nameBuf.slice(0, nameLen[0]))
            : undefined;
        if (isDebug()) workerConsoleLog(`uname returned ${output}`);

        // Check user buffer size is enough
        if (outputBuffer.byteLength <= nameLen[0]) {
          return {
            exitStatus: constants.WASI_ENOBUFS,
            outputSize: 0,
          };
        }

        outputBuffer.set(nameBuf.slice(0, nameLen[0]), 0);
        outputBuffer.set([0], nameLen[0]);

        return {
          exitStatus: err,
          outputSize: nameLen[0],
        };
      }

      default: {
        if (isDebug()) workerConsoleLog(`Special command ${command} not found.`);
        return { exitStatus: constants.WASI_ENOSYS, outputSize: 0 };
      }
    }
  }

  function path_readlink(
    fd: number,
    pathPtr: ptr,
    pathLen: number,
    bufferPtr: ptr,
    bufferLen: number,
    bufferUsedPtr: ptr,
  ) {
    if (isDebug()) workerConsoleLog(
      `path_readlink(${fd}, ${pathPtr}, ${pathLen}, ${bufferPtr}, ${bufferLen}, ${bufferUsedPtr})`,
    );
    const view8 = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const path = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );
    if (isDebug()) workerConsoleLog(`path is ${path}, buffer_len = ${bufferLen}, fd = ${fd}`);
    // special case, path_readlink is used for spawning subprocesses
    if (path[0] === "!") {
      const outputBuffer =
        bufferPtr !== 0
          ? new Uint8Array(memory.buffer, bufferPtr, bufferLen)
          : new Uint8Array();

      const { exitStatus, outputSize } = specialParse(
        path.slice(1),
        outputBuffer,
      );

      // ensure that syscall output doesn't exceed buffer size and the buffer pointer is not NULL
      if (exitStatus !== constants.WASI_ENOBUFS && bufferPtr !== 0) {
        view.setUint32(bufferUsedPtr, outputSize, true);
      }
      return exitStatus;
    }

    const sharedBuffer = new SharedArrayBuffer(4 + bufferLen + 4); // lock, path buffer, buffer used
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const bufferUsed = new Int32Array(sharedBuffer, 4, 1);
    const buffer = new Uint8Array(sharedBuffer, 8, bufferLen);
    sendToKernel([
      "path_readlink",
      {
        sharedBuffer,
        fd,
        path,
        bufferLen,
      } as PathReadlinkArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    view8.set(buffer, bufferPtr);
    view.setUint32(bufferUsedPtr, bufferUsed[0], true);

    return constants.WASI_ESUCCESS;
  }

  function path_remove_directory(fd: number, pathPtr: ptr, pathLen: number) {
    if (isDebug()) workerConsoleLog(`path_remove_directory(${fd}, ${pathPtr}, ${pathLen})`);

    const view8 = new Uint8Array(memory.buffer);

    const path = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "path_remove_directory",
      { sharedBuffer, fd, path } as PathRemoveEntryArgs,
    ]);
    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  function path_rename(
    oldFd: number,
    oldPathPtr: ptr,
    oldPathLen: number,
    newFd: number,
    newPathPtr: ptr,
    newPathLen: number,
  ) {
    const view8 = new Uint8Array(memory.buffer);
    const oldPath = new TextDecoder().decode(
      view8.slice(oldPathPtr, oldPathPtr + oldPathLen),
    );
    const newPath = new TextDecoder().decode(
      view8.slice(newPathPtr, newPathPtr + newPathLen),
    );

    if (isDebug()) workerConsoleLog(
      `path_rename(${oldFd}, ${oldPath}, ${oldPathLen}, ${newFd}, ${newPath}, ${newPathLen})`,
    );

    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "path_rename",
      { sharedBuffer, oldFd, oldPath, newFd, newPath } as PathRenameArgs,
    ]);
    waitForKernel(lck);
    return Atomics.load(lck, 0);
  }

  function path_unlink_file(fd: number, pathPtr: ptr, pathLen: number) {
    if (isDebug()) workerConsoleLog(`path_unlink_file(${fd}, ${pathPtr}, ${pathLen})`);

    const view8 = new Uint8Array(memory.buffer);

    const path = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "path_unlink_file",
      { sharedBuffer, fd, path } as PathRemoveEntryArgs,
    ]);
    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  // It does not call the kernel, so a program that computes for a long time can
  // use it to check for signals and to stop if it has been told to. EINTR means
  // that the program has to take the signals, only a program that has set
  // signal handlers can get it.
  function sched_yield() {
    if (signalState !== undefined) {
      // Atomics.wait is slow even if it returns at once
      if (Atomics.load(signalState, constants.SIGNAL_STATE_STOPPED) !== 0) {
        setWaiting(true);
        Atomics.wait(signalState, constants.SIGNAL_STATE_STOPPED, 1);
        setWaiting(false);
      }
      stopIfTerminated();
      if (Atomics.load(signalState, constants.SIGNAL_STATE_PENDING) !== 0)
        return constants.WASI_EINTR;
    }
    if (framebufferMapping?.isMapped && framebufferMapping.remainingTime <= 0)
      framebufferMapping.copy(memory.buffer);
    sharedMemory?.duringComputation();
    linker?.synchronize();

    // It has to be fast, so there is no debug message
    return constants.WASI_ESUCCESS;
  }

  function fd_prestat_get(fd: number, buf: ptr) {
    if (isDebug()) workerConsoleLog(`fd_prestat_get(${fd}, 0x${buf.toString(16)})`);
    const view = new DataView(memory.buffer);

    const sharedBuffer = new SharedArrayBuffer(4 + 4 + 1); // lock, name length, preopen_type
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const nameLen = new Int32Array(sharedBuffer, 4, 1);
    const fileType = new Uint8Array(sharedBuffer, 8, 1);

    sendToKernel(["fd_prestat_get", { sharedBuffer, fd } as FdPrestatGetArgs]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err === constants.WASI_ESUCCESS) {
      view.setUint8(buf, fileType[0]);
      view.setUint32(buf + 4, nameLen[0], true);
      if (isDebug()) workerConsoleLog(
        `fd_prestat_get returned filetype type ${fileType[0]} of size ${nameLen[0]}`,
      );
    } else {
      if (isDebug()) workerConsoleLog(`fd_prestat_get returned ${err}`);
    }
    return err;
  }

  function fd_prestat_dir_name(fd: number, pathPtr: ptr, pathLen: number) {
    if (isDebug()) workerConsoleLog(
      `fd_prestat_dir_name(${fd}, 0x${pathPtr.toString(16)}, ${pathLen})`,
    );
    const view8 = new Uint8Array(memory.buffer);
    const sharedBuffer = new SharedArrayBuffer(4 + pathLen); // lock, path
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    const path = new Uint8Array(sharedBuffer, 4, pathLen);

    sendToKernel([
      "fd_prestat_dir_name",
      { sharedBuffer, fd, pathLen } as FdPrestatDirNameArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err === constants.WASI_ESUCCESS) {
      view8.set(path, pathPtr);
    }
    const pathStr = new TextDecoder().decode(
      view8.slice(pathPtr, pathPtr + pathLen),
    );
    if (isDebug()) workerConsoleLog(
      `prestat returned ${err}, "${pathStr}" of size ${pathLen}`,
    );
    return err;
  }

  function fd_datasync(fd: number) {
    return fd_sync(fd);
  }

  function fd_filestat_set_size(fd: number, size: bigint) {
    if (isDebug()) workerConsoleLog(`fd_filestat_set_size(${fd}, ${size})`);

    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "fd_filestat_set_size",
      { sharedBuffer, fd, size } as FilestatSetSizeArgs,
    ]);
    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  function fd_sync(fd: number) {
    if (isDebug()) workerConsoleLog(`fd_sync(${fd})`);

    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel(["fd_sync", { sharedBuffer, fd } as FdSyncArgs]);
    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  function path_symlink(
    oldPathPtr: ptr,
    oldPathLen: number,
    newFd: number,
    newPathPtr: ptr,
    newPathLen: number,
  ) {
    if (isDebug()) workerConsoleLog(
      `path_symlink(0x${oldPathPtr.toString(
        16,
      )}, ${oldPathLen}, ${newFd}, 0x${newPathPtr.toString(16)}, ${newPathLen})`,
    );
    const view8 = new Uint8Array(memory.buffer);

    const oldPath = new TextDecoder().decode(
      view8.slice(oldPathPtr, oldPathPtr + oldPathLen),
    );
    const newPath = new TextDecoder().decode(
      view8.slice(newPathPtr, newPathPtr + newPathLen),
    );
    if (isDebug()) workerConsoleLog(`path_symlink: ${newPath} --> ${oldPath}`);

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "path_symlink",
      {
        sharedBuffer,
        targetPath: oldPath,
        linkFd: newFd,
        linkPath: newPath,
      } as PathSymlinkArgs,
    ]);

    waitForKernel(lck);

    let err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`path_symlink returned ${err}`);
    return err;
  }

  function path_link(
    oldFd: number,
    oldFlags: LookupFlags,
    oldPathPtr: ptr,
    oldPathLen: number,
    newFd: number,
    newPathPtr: ptr,
    newPathLen: number,
  ) {
    if (isDebug()) workerConsoleLog(
      `path_link(${oldFd}, ${oldFlags}, ${oldPathPtr}, ${oldPathLen}, ${newFd}, ${newPathPtr}, ${newPathLen})`,
    );

    const view8 = new Uint8Array(memory.buffer);

    const oldPath = new TextDecoder().decode(
      view8.slice(oldPathPtr, oldPathPtr + oldPathLen),
    );
    const newPath = new TextDecoder().decode(
      view8.slice(newPathPtr, newPathPtr + newPathLen),
    );

    if (isDebug()) workerConsoleLog(`path_link: ${newPath} -> ${oldPath}`);

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "path_link",
      {
        sharedBuffer,
        oldFd,
        oldFlags,
        oldPath,
        newFd,
        newPath,
      } as PathLinkArgs,
    ]);

    waitForKernel(lck);

    return Atomics.load(lck, 0);
  }

  function poll_oneoff(
    subscriptionsPtr: ptr,
    eventsPtr: ptr,
    nSubscriptions: number,
    nEvents: ptr,
  ) {
    if (isDebug()) workerConsoleLog(
      `poll_oneoff(${subscriptionsPtr}, ${eventsPtr}, ${nSubscriptions}, ${nEvents})`,
    );
    const view = new DataView(memory.buffer);
    // Buffer for sending occured events from kernel back to the process
    // it can hold up to nSubscriptions events
    const eventBuf = new SharedArrayBuffer(POLL_EVENT_BUFSIZE * nSubscriptions);

    var minRemaining = BigInt((1n << 63n) - 1n);

    const fdSubs = new Array<FdEventSub>();

    let lastClockUserdata: bigint;
    let lastClock: ClockSub = undefined;

    for (let i = 0; i < nSubscriptions; i += 1) {
      const userdata = view.getBigUint64(subscriptionsPtr, true);
      subscriptionsPtr += 8; // userdata offset
      const eventType = view.getUint8(subscriptionsPtr);
      subscriptionsPtr += 1; // tag offset

      let fdSub;
      switch (eventType) {
        case constants.WASI_EVENTTYPE_CLOCK: {
          subscriptionsPtr += 7; // padding to 8
          const clockId = view.getUint32(subscriptionsPtr, true);
          subscriptionsPtr += 8; // clockId offset
          const timeout = view.getBigUint64(subscriptionsPtr, true);
          subscriptionsPtr += 8; // timeout offset
          const precision = view.getBigUint64(subscriptionsPtr, true);
          subscriptionsPtr += 8; // precision offset
          const subClockFlags = view.getUint16(subscriptionsPtr, true);
          subscriptionsPtr += 8; // flags offset + padding to 8

          const absolute = subClockFlags === 1;

          if (isDebug()) workerConsoleLog(
            `clockId = ${clockId}, timeout = ${timeout}, precision = ${precision}, absolute = ${absolute}`,
          );

          // The kernel gets the time left, so the timeout is always relative
          const remaining = utils.remainingTime(
            timeout,
            absolute,
            utils.now(clockId, utils.msToNs(cpuTimeStart)),
          );

          if (minRemaining > remaining) {
            minRemaining = remaining;
            lastClock = {
              clockId,
              timeout: remaining,
              precision,
              flags: 0,
            } as ClockSub;
            lastClockUserdata = userdata;
          }
          continue;
        }
        case constants.WASI_EVENTTYPE_FD_WRITE:
        case constants.WASI_EVENTTYPE_FD_READ: {
          subscriptionsPtr += 7; // padding to 8
          const fd = view.getUint32(subscriptionsPtr, true);
          subscriptionsPtr += 32; // file descriptor offset + subscription padding

          if (isDebug()) workerConsoleLog(`read data from fd = ${fd}`);

          fdSub = { fd } as FdReadWriteSub;

          break;
        }
        default:
          // There is no more event types
          return constants.WASI_EINVAL;
      }

      if (fdSub) fdSubs.push({ userdata, eventType, event: fdSub });
    }

    if (lastClock) {
      fdSubs.push({
        userdata: lastClockUserdata,
        eventType: constants.WASI_EVENTTYPE_CLOCK,
        event: lastClock,
      });
    }

    // lock + number of events that occured
    const sharedBuffer = new SharedArrayBuffer(4 + 4);
    const lock = new Int32Array(sharedBuffer, 0, 2);
    lock[0] = -1;
    lock[1] = 0;

    if (fdSubs.length > 0) {
      sendToKernel([
        "poll_oneoff",
        {
          sharedBuffer,
          subs: fdSubs,
          eventBuf,
          timeout: minRemaining,
        } as PollOneoffArgs,
      ]);
      waitForKernel(lock);
    }

    const nOccured = lock[1];
    new Uint8Array(memory.buffer, eventsPtr, nOccured * POLL_EVENT_BUFSIZE).set(
      new Uint8Array(eventBuf, 0, nOccured * POLL_EVENT_BUFSIZE),
    );

    view.setInt32(nEvents, nOccured, true);
    return lock[0] === -1 ? constants.WASI_ESUCCESS : lock[0];
  }

  const placeholder = () => {
    if (isDebug()) workerConsoleLog(
      `> Entering stub ${new Error().stack.split("\n")[2].trim().split(" ")[1]}`,
    );
    return constants.WASI_ESUCCESS;
  };

  function fd_advice() {
    return placeholder();
  }

  function fd_allocate() {
    return placeholder();
  }

  function fd_fdstat_set_rights() {
    return placeholder();
  }

  function fd_fdstat_set_flags(fd: number, flags: number) {
    if (isDebug()) workerConsoleLog(`fd_fdstat_set_flags(${fd}, ${flags})`);

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "fd_fdstat_set_flags",
      { sharedBuffer, fd, flags } as FdFdstatSetFlagsArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`fd_fdstat_set_flags returned error: ${err}`);

    return err;
  }

  function fd_renumber(fd: number, newFd: number) {
    // We ignore WASI spec, fd_renumber behaves like dup2 in unix
    if (isDebug()) workerConsoleLog(`fd_renumber(${fd}, ${newFd})`);

    const sharedBuffer = new SharedArrayBuffer(4); // lock
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel([
      "fd_renumber",
      { sharedBuffer, fd, newFd } as FdRenumberArgs,
    ]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`fd_renumber returned ${err}`);
    return err;
  }

  function fd_tell(fd: number, pos: ptr) {
    if (isDebug()) workerConsoleLog(`fd_tell(${fd}, 0x${pos.toString(16)})`);
    const view = new DataView(memory.buffer);

    const sharedBuffer = new SharedArrayBuffer(8 + 4); // offset, lock
    const offset = new BigInt64Array(sharedBuffer, 0, 1);
    const lck = new Int32Array(sharedBuffer, 8, 1);
    lck[0] = -1;

    sendToKernel(["fd_tell", { sharedBuffer, fd } as FdTellArgs]);
    waitForKernel(lck);

    const err = Atomics.load(lck, 0);
    if (err === constants.WASI_ESUCCESS) {
      view.setBigUint64(pos, offset[0], true);
      if (isDebug()) workerConsoleLog(`fd_tell returned offset: ${offset[0]}`);
    } else {
      if (isDebug()) workerConsoleLog(`fd_tell returned error: ${err}`);
    }
    return err;
  }

  function path_filestat_set_times(
    fd: number,
    flags: LookupFlags,
    path: ptr,
    path_len: number,
    st_atim: bigint,
    st_mtim: bigint,
    fst_flags: number,
  ) {
    if (isDebug()) workerConsoleLog(
      `path_filestat_set_times(${fd}, ${flags}, ${path}, ${path_len}, ${st_atim}, ${st_mtim}, ${fst_flags})`,
    );
    const view8 = new Uint8Array(memory.buffer);

    const path_ = new TextDecoder().decode(view8.slice(path, path + path_len));
    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    sendToKernel([
      "path_filestat_set_times",
      {
        sharedBuffer,
        fd,
        flags,
        path: path_,
        st_atim,
        st_mtim,
        fst_flags,
      } as FilestatSetTimesArgs,
    ]);
    waitForKernel(lck);
    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`path_filestat_set_times returned ${err}`);
    return err;
  }

  function proc_raise() {
    return placeholder();
  }

  function sock_accept() {
    return placeholder();
  }

  function sock_recv() {
    return placeholder();
  }

  function sock_send() {
    return placeholder();
  }

  function sock_shutdown() {
    return placeholder();
  }

  function fd_advise() {
    return placeholder();
  }

  function fd_filestat_set_times(
    fd: number,
    st_atim: bigint,
    st_mtim: bigint,
    fst_flags: number,
  ) {
    if (isDebug()) workerConsoleLog(
      `fd_filestat_set_times(${fd}, ${st_atim}, ${st_mtim}, ${fst_flags})`,
    );
    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;
    sendToKernel([
      "fd_filestat_set_times",
      {
        sharedBuffer,
        fd,
        st_atim,
        st_mtim,
        fst_flags,
      } as FilestatSetTimesArgs,
    ]);
    waitForKernel(lck);
    const err = Atomics.load(lck, 0);
    if (isDebug()) workerConsoleLog(`fd_filestat_set_times returned ${err}`);
    return err;
  }

  return {
    environ_sizes_get,
    args_sizes_get,
    fd_prestat_get,
    fd_fdstat_get,
    fd_filestat_get,
    fd_read,
    fd_write,
    fd_prestat_dir_name,
    environ_get,
    args_get,
    poll_oneoff,
    proc_exit,
    fd_close,
    fd_seek,
    random_get,
    clock_time_get,
    fd_readdir,
    path_create_directory,
    path_filestat_get,
    path_link,
    path_open,
    path_readlink,
    path_remove_directory,
    path_rename,
    path_unlink_file,
    sched_yield,
    fd_datasync,
    fd_filestat_set_size,
    fd_sync,
    path_symlink,
    clock_res_get,
    fd_advise,
    fd_allocate,
    fd_fdstat_set_flags,
    fd_fdstat_set_rights,
    fd_tell,
    fd_filestat_set_times,
    fd_pread,
    fd_advice,
    fd_pwrite,
    fd_renumber,
    path_filestat_set_times,
    proc_raise,
    sock_accept,
    sock_recv,
    sock_send,
    sock_shutdown,
  };
}

function WASIThreads(): WASIThreadsCallbacks {
  function thread_spawn(startArgs: ptr): number {
    if (isDebug()) workerConsoleLog(`thread_spawn for pid ${myself}`);
    const sharedBuffer = new SharedArrayBuffer(4);
    const lck = new Int32Array(sharedBuffer, 0, 1);
    lck[0] = -1;

    sendToKernel(["thread-spawn",
                 { sharedBuffer, processMemory: memory, startArgsPtr: startArgs } as ThreadSpawnArgs]);
    waitForKernel(lck);

    const tid = Atomics.load(lck, 0);
    return tid;
  }

  return {
    "thread-spawn": thread_spawn,
  }
}

function openLinker(module: WebAssembly.Module, moduleImports: WASIModuleImports) {
  if (libraries === undefined) return;
  linker = new DynamicLinker(memory, module, libraries, (changed) => {
    libraries = changed;
    sendToKernel(["libraries", changed]);
  }, lazyFunctions);
  moduleImports.jswasi_dl = linker.imports;
}

async function startThread(module: WebAssembly.Module, moduleImports: WASIModuleImports) {
  moduleImports.env = { memory };
  if (isDebug()) workerConsoleLog(`WebAssembly.instantiate thread`);
  openLinker(module, moduleImports);
  instance = await instantiate(module, moduleImports);

  if (linker !== undefined) {
    // See `struct start_args` in pthread_create.c of wasi-libc
    const [stack, tls] = new Uint32Array(memory.buffer, threadStartArgs, 2);
    linker.attach(instance);
    linker.startThread(stack, tls);
  }

  // @ts-ignore
  instance.exports.wasi_thread_start(myself, threadStartArgs);
 }

async function importWasmModule(
  module: WebAssembly.Module,
  wasiCallbacksConstructor: (snapshot0: boolean) => WASICallbacks,
) {
  if (!WebAssembly.instantiate) {
    console.error("WebAssembly.instantiate is not supported");
    return;
  }

  let imps = WebAssembly.Module.imports(module);
  let wasiCallbacks;

  for (const imp of imps) {
    if (imp.module === "wasi_snapshot_preview1") {
      wasiCallbacks = wasiCallbacksConstructor(false);
      break;
    } else if (imp.module === "wasi_unstable") {
      wasiCallbacks = wasiCallbacksConstructor(true);
      break;
    }
  }

  if (wasiCallbacks === undefined) throw Error("Unsupported wasm format");

  const moduleImports: WASIModuleImports = {
    wasi_snapshot_preview1: wasiCallbacks,
    wasi_unstable: wasiCallbacks,
    wasi: WASIThreads(),
  };

  if (threadStartArgs) {
    try {
      await startThread(module, moduleImports);
      sendToKernel(["thread_exit"]);
      self.close();
    } catch (error) {
      // An error in one thread stops the process
      if (isDebug()) workerConsoleLog(`Error in a thread: ${error}`)
      logError(error);
      doExit(255);
    }

    return;
  }

  if (memoryInfo?.isShared) {
    if (isDebug()) workerConsoleLog("Process will use shared memory");
    memory = new WebAssembly.Memory({
      initial: Math.max(
        memoryInfo.pages,
        (forkState?.memory.byteLength ?? 0) / constants.WASM_PAGE_SIZE,
      ),
      maximum: memoryInfo.maximum ?? 65536,
      shared: true,
    });
    // The program checks in its memory if it has to initialize it
    if (forkState) new Uint8Array(memory.buffer).set(new Uint8Array(forkState.memory));
    moduleImports.env = { memory };
  }

  if (isDebug()) workerConsoleLog("WebAssembly.instantiate");

  openLinker(module, moduleImports);
  instance = await instantiate(module, moduleImports);
  linker?.attach(instance);
  if (!memoryInfo?.isShared)
    memory = instance.exports["memory"] as WebAssembly.Memory;

  try {
    if (forkState) {
      const { memory: parentMemory, arg } = forkState;
      forkState = undefined;
      if (!memoryInfo?.isShared) {
        const missing = parentMemory.byteLength - memory.buffer.byteLength;
        if (missing > 0) memory.grow(missing / constants.WASM_PAGE_SIZE);
        new Uint8Array(memory.buffer).set(new Uint8Array(parentMemory));
      }

      framebufferMapping?.inherit(memory.buffer);
      attachInherited();
      // See `struct fork_state` in wasi_posix.c
      if (linker !== undefined)
        linker.startFork(new Uint32Array(memory.buffer, arg, 3)[2]);
      // @ts-ignore
      instance.exports["wasi_fork_start"](myself, arg);
      doExit(0);
      return;
    }

    // @ts-ignore
    // eslint-disable-next-line no-underscore-dangle
    instance.exports._start();
    doExit(0);
  } catch (error: any) {
    if (isDebug()) workerConsoleLog(`error: ${error}`);
    logError(error);
    doExit(255);
  }
}

async function start_wasm() {
  if (started && mod) {
    if (isDebug()) workerConsoleLog("Loading a module");
    try {
      await importWasmModule(mod, WASI);
    } catch (err) {
      if (isDebug()) workerConsoleLog(`Failed instantiating WASM module: ${err}`);
      logError(err);
      doExit(255);
    }
    if (isDebug()) workerConsoleLog("done.");
  } else {
    setTimeout(() => {
      start_wasm();
    }, 0);
  }
}
