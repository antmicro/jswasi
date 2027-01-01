import { LookupFlags } from "./filesystem/filesystem.js";

export type UserData = bigint;
export type EventType = number;

export const POLL_EVENT_BUFSIZE = 32;
export type PollEvent = {
  userdata: UserData;
  error: number;
  eventType: EventType;
  nbytes: bigint;
};

export type FdFdstatGetArgs = { sharedBuffer: SharedArrayBuffer; fd: number };

export type FdWriteArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  size: number;
  // undefined for fd_write, it uses the cursor of the descriptor
  offset?: bigint;
};

export type FdCloseArgs = { sharedBuffer: SharedArrayBuffer; fd: number };

export type FdReadArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  len: number;
  offset: bigint;
};

export type FdReaddirArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  cookie: bigint;
  bufLen: number;
};

export type FdSeekArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  offset: bigint;
  whence: number;
};

export type PathCreateDirectoryArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  path: string;
};

export type FilestatGetArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  path: string;
  lookupFlags: LookupFlags;
};

export type PathOpenArgs = {
  sharedBuffer: SharedArrayBuffer;
  dirFd: number;
  path: string;
  lookupFlags: number;
  openFlags: number;
  fsRightsBase: bigint;
  fsRightsInheriting: bigint;
  fdFlags: number;
};

export type Redirect = {
  type: number;
  fd_dst: number;
  path: string;
  fd_src: number;
};

export type SpawnArgs = {
  path: string;
  args: string[];
  env: Record<string, string>;
  sharedBuffer: SharedArrayBuffer;
  background: boolean;
  redirects: Redirect[];
  // Name of the program from its path is used by default
  argv0?: string;
  // Mask of ignored signals, inherited from the parent by default
  ignoredSignals?: number;
  // The program replaces its parent, like after exec() in POSIX
  exec?: boolean;
  // Start a background program in a new session, so also in a new process group
  session?: boolean;
  // Process group of a background program, inherited by default, 0 is a new one
  pgid?: number;
  // Make the process group of a background program the foreground one
  foreground?: boolean;
};

export type ChdirArgs = { dir: string; sharedBuffer: SharedArrayBuffer };

export type GetCwdArgs = {
  bufLen: number;
  sharedBuffer: SharedArrayBuffer;
};

export type SetEnvArgs = {
  key: string;
  value: string;
  sharedBuffer: SharedArrayBuffer;
};

export type SetEchoArgs = {
  shouldEcho: string;
  sharedBuffer: SharedArrayBuffer;
};

export type IsAttyArgs = { sharedBuffer: SharedArrayBuffer; fd: number };

export type GetPidArgs = { sharedBuffer: SharedArrayBuffer };

export type PathReadlinkArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  path: string;
  bufferLen: number;
};

export type PathRemoveEntryArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  path: string;
};

export type FdPrestatGetArgs = { sharedBuffer: SharedArrayBuffer; fd: number };

export type FdPrestatDirNameArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  pathLen: number;
};

export type PathSymlinkArgs = {
  sharedBuffer: SharedArrayBuffer;
  targetPath: string;
  linkFd: number;
  linkPath: string;
};

export type PathLinkArgs = {
  sharedBuffer: SharedArrayBuffer;
  oldFd: number;
  oldFlags: LookupFlags;
  oldPath: string;
  newFd: number;
  newPath: string;
};

export type PathRenameArgs = {
  sharedBuffer: SharedArrayBuffer;
  oldFd: number;
  oldPath: string;
  newFd: number;
  newPath: string;
};

export type FdTellArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
};

export type FilestatSetTimesArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  flags: LookupFlags;
  path: string;
  st_atim: bigint;
  st_mtim: bigint;
  fst_flags: number;
};

export type ClockSub = {
  userdata: bigint;
  clockId: number;
  timeout: bigint;
  precision: bigint;
  flags: number;
};

export type FdReadWriteSub = {
  fd: number;
};

export type FdEventSub = {
  userdata: bigint;
  eventType: number;
  event: FdReadWriteSub | ClockSub;
};

export type PollOneoffArgs = {
  sharedBuffer: SharedArrayBuffer;
  subs: Array<FdEventSub>;
  eventBuf: SharedArrayBuffer;
  timeout?: bigint;
};

export type EventSourceArgs = {
  sharedBuffer: SharedArrayBuffer;
  eventMask: EventType;
};

export type AttachSigIntArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
};

export type CleanInodesArgs = {
  sharedBuffer: SharedArrayBuffer;
};

export type FdSyncArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
};

export type FilestatSetSizeArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  size: bigint;
};

export type SignalActionsArgs = {
  sharedBuffer: SharedArrayBuffer;
  // Bit n of a mask stands for signal n
  caught?: number;
  ignored?: number;
};

export type TakeSignalsArgs = {
  sharedBuffer: SharedArrayBuffer;
  wait: boolean;
};

export type SetTimerArgs = {
  sharedBuffer: SharedArrayBuffer;
  // Milliseconds, 0 disarms the timer. It does not change if it is undefined.
  value?: number;
  // Milliseconds between the next signals, 0 for a single one
  interval?: number;
};

export type ForkArgs = {
  sharedBuffer: SharedArrayBuffer;
  // Copy of the memory of the process
  memory: ArrayBuffer;
  // Passed to wasi_fork_start in the child
  arg: number;
};

export type ShmgetArgs = {
  sharedBuffer: SharedArrayBuffer;
  key: number;
  size: number;
  flags: number;
};

export type ShmctlArgs = {
  sharedBuffer: SharedArrayBuffer;
  id: number;
  isRemoval: boolean;
};

export type ShmatArgs = {
  sharedBuffer: SharedArrayBuffer;
  id: number;
  address: number;
  isReadOnly: boolean;
};

export type ShmdtArgs = {
  sharedBuffer: SharedArrayBuffer;
  address: number;
};

export type SetsidArgs = {
  sharedBuffer: SharedArrayBuffer;
};

export type SetpgidArgs = {
  sharedBuffer: SharedArrayBuffer;
  pid: number;
  pgid: number;
};

export type KlogctlArgs = {
  sharedBuffer: SharedArrayBuffer;
  type: number;
  size: number;
};

export type GetpgidArgs = {
  sharedBuffer: SharedArrayBuffer;
  pid: number;
};

export type WaitpidArgs = {
  sharedBuffer: SharedArrayBuffer;
  pid: number;
  options: number;
};

export type KillArgs = {
  sharedBuffer: SharedArrayBuffer;
  processId: number;
  signalNumber: number;
};

export type IoctlArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  command: number;
  // Bits 8-15 of the request, they tell which kind of device it is for
  type: number;
};

export type FdRenumberArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  newFd: number;
};

export type FdFdstatSetFlagsArgs = {
  sharedBuffer: SharedArrayBuffer;
  fd: number;
  flags: number;
};

export type MountArgs = {
  sharedBuffer: SharedArrayBuffer;
  sourceFd: number;
  sourcePath: string;
  targetFd: number;
  targetPath: string;
  filesystemType: string;
  mountFlags: bigint;
  data: string;
};

export type UmountArgs = {
  sharedBuffer: SharedArrayBuffer;
  path: string;
};

// The result is one or more numbers, depending on `op`
export type SocketArgs = {
  sharedBuffer: SharedArrayBuffer;
  // `socket` and `pair` return new descriptors, `accept` a descriptor,
  // `take_fds` the number of received descriptors and the descriptors
  // The packet sockets keep the boundaries of messages (SOCK_SEQPACKET)
  op:
    | "socket"
    | "pair"
    | "packet_socket"
    | "packet_pair"
    | "bind"
    | "listen"
    | "connect"
    | "accept"
    | "shutdown"
    | "pass_fds"
    | "take_fds";
  fd: number;
  path?: string;
  // Descriptors for `pass_fds`
  fds?: number[];
  // Directions for `shutdown`: 1 is reading, 2 is writing
  how?: number;
};

export type InotifyArgs = {
  sharedBuffer: SharedArrayBuffer;
  op: "init" | "add" | "remove";
  fd?: number;
  path?: string;
  mask?: number;
  watch?: number;
};

export type MknodArgs = {
  sharedBuffer: SharedArrayBuffer;
  path: string;
  dev: number;
};

export const enum UnameNameType {
  Href = 0,
  Protocol,
  Host,
  Port,
  Pathname,
  Search,
  Hash,
  Origin,
  UserAgent
}

export type StatfsArgs = {
  sharedBuffer: SharedArrayBuffer;
  path: string;
};

export type UnameArgs = {
  sharedBuffer: SharedArrayBuffer;
  nameType: number;
  bufLen: number;
};

export type ThreadSpawnArgs = {
  sharedBuffer: SharedArrayBuffer;
  processMemory: WebAssembly.Memory;
  startArgsPtr: number;
};
