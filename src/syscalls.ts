import * as constants from "./constants.js";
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
  SetEchoArgs,
  SetEnvArgs,
  SpawnArgs,
  PathRenameArgs,
  FilestatSetTimesArgs,
  PollOneoffArgs,
  EventSourceArgs,
  AttachSigIntArgs,
  CleanInodesArgs,
  KillArgs,
  WaitpidArgs,
  SignalActionsArgs,
  TakeSignalsArgs,
  InotifyArgs,
  SetTimerArgs,
  FdSyncArgs,
  FilestatSetSizeArgs,
  SetpgidArgs,
  SetsidArgs,
  ShmatArgs,
  ShmctlArgs,
  ShmdtArgs,
  ShmgetArgs,
  ForkArgs,
  GetpgidArgs,
  KlogctlArgs,
  IoctlArgs,
  ClockSub,
  PollEvent,
  FdReadWriteSub,
  FdRenumberArgs,
  FdFdstatSetFlagsArgs,
  MountArgs,
  UmountArgs,
  MknodArgs,
  SocketArgs,
  UnameArgs,
  StatfsArgs,
  UnameNameType,
  ThreadSpawnArgs,
} from "./types.js";
import ProcessManager, { DEFAULT_WORK_DIR, DescriptorEntry, FdTable } from "./process-manager.js";
import { EventSource } from "./devices.js";
import { TerminalDescriptor } from "./filesystem/virtual-filesystem/terminals/terminal-descriptor.js";
import { socketCall } from "./filesystem/virtual-filesystem/devices/socket.js";
import { FileEvent, inotifyCall, isWatched, notifyDescriptor } from "./filesystem/file-events.js";
import { Descriptor, Fdflags, LookupFlags, OpenFlags, Rights } from "./filesystem/filesystem.js";
import type { Library } from "./dynamic-linker.js";
import { KernelLog, klogType, logLevel } from "./kernel-log.js";
import {
  basename,
  formatKernelLog,
  msToNs,
  realpath,
  nsToTimerDelay,
  remainingTime,
} from "./utils.js";
import { FsaFilesystem } from "./filesystem/fsa-filesystem/fsa-filesystem.js";

declare global {
  interface Window {
    exitCode: number;
    alive: boolean;
  }
}

// Only processes that catch signals can get EINTR from them. Reads and writes
// also do, but only if they have to wait.
const INTERRUPTIBLE_SYSCALLS = ["poll_oneoff", "waitpid"];

// Syscalls that threads make for the whole process
const PROCESS_SYSCALLS = [
  "proc_exit",
  "chdir",
  "getcwd",
  "getpid",
  "set_env",
  "set_echo",
  "spawn",
  "attach_sigint",
  "event_source_fd",
  "setpgid",
  "fork",
  "setsid",
  "shmget",
  "shmctl",
  "shmat",
  "shmdt",
  "getpgid",
  "signal_actions",
  "take_signals",
  "set_timer",
  "waitpid",
  "ioctl",
  "socket",
  "inotify",
];

// The process does not wait for a reply
const MESSAGES = ["console", "log", "libraries"];

// Open a file for a process and tell those that watch it
async function openFile(
  processManager: ProcessManager,
  dir: Descriptor | undefined,
  path: string,
  lookupFlags: LookupFlags,
  openFlags: OpenFlags,
  fdFlags: Fdflags,
  rights: Rights,
  rightsInheriting: Rights,
  processId: number
): Promise<{ err: number; desc: Descriptor }> {
  const { filesystem } = processManager;
  const open = (oflags: OpenFlags, base: Rights, inheriting: Rights) =>
    filesystem.openat(dir, path, lookupFlags, oflags, fdFlags, base, inheriting, processId);

  if (!isWatched()) return await open(openFlags, rights, rightsInheriting);

  const isNew =
    (openFlags & constants.WASI_O_CREAT) !== 0 &&
    (await open(0, 0n, 0n)).err === constants.WASI_ENOENT;
  const result = await open(openFlags, rights, rightsInheriting);
  if (result.err === constants.WASI_ESUCCESS) {
    if (isNew) notifyDescriptor(result.desc, FileEvent.CREATE);
    else if (openFlags & constants.WASI_O_TRUNC)
      notifyDescriptor(result.desc, FileEvent.MODIFY);
    notifyDescriptor(result.desc, FileEvent.OPEN);
  }
  return result;
}

export default async function syscallCallback(
  event: MessageEvent,
  processManager: ProcessManager
): Promise<void> {
  const [processId, action] = event.data;
  const process = processManager.processInfos[processId];
  const isBlocking = !MESSAGES.includes(action);

  if (isBlocking && process !== undefined) {
    process.enterSyscall();
    process.syscallBuffer = event.data[2]?.sharedBuffer;
  }
  await handleSyscall(event, processManager);
  // The spawn syscall lasts until a foreground child terminates
  if (
    isBlocking &&
    process !== undefined &&
    process === processManager.processInfos[processId] &&
    !processManager.hasForegroundChild(process)
  )
    process.leaveSyscall();
}

async function handleSyscall(
  event: MessageEvent,
  processManager: ProcessManager
): Promise<void> {
  const [threadId, action, data] = event.data;
  // The process might have been terminated because of another thread
  if (processManager.processInfos[threadId] === undefined) return;
  const processId = PROCESS_SYSCALLS.includes(action)
    ? processManager.processInfos[threadId].tgid
    : threadId;
  const fullCommand = processManager.processInfos[processId].cmd;
  const processName = fullCommand.substr(fullCommand.lastIndexOf("/") + 1);

  // A stopped process waits in its first syscall
  if (processManager.isStopped(processId) && !MESSAGES.includes(action))
    await processManager.whenContinued(processId);
  if (processManager.processInfos[processId] === undefined) return;

  // Let the process handle its signals before it blocks
  if (
    INTERRUPTIBLE_SYSCALLS.includes(action) &&
    processManager.processInfos[processId].pendingSignals !== 0
  ) {
    const lck = new Int32Array(data.sharedBuffer, 0, 1);
    Atomics.store(lck, 0, constants.WASI_EINTR);
    Atomics.notify(lck, 0);
    return;
  }

  switch (action) {
    case "console": {
      console.log(
        `%c [dbg (%c${processName}:${processId}%c)] %c ${data}`,
        "background:black; color: white;",
        "background:black; color:yellow;",
        "background: black; color:white;",
        "background:default; color: default;"
      );
      break;
    }
    case "log": {
      processManager.log.add(
        formatKernelLog(`${processName}[${processId}]: ${data}`),
        logLevel.ERROR
      );
      break;
    }
    case "libraries": {
      // New threads load them also
      const { tgid } = processManager.processInfos[processId];
      processManager.processInfos[tgid].libraries = data as Library[];
      break;
    }
    case "klogctl": {
      const { sharedBuffer, type, size } = data as KlogctlArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const result = new Int32Array(sharedBuffer, 4, 1);

      if (type === klogType.SIZE_BUFFER) result[0] = KernelLog.size;
      if (type === klogType.READ_ALL || type === klogType.READ_CLEAR) {
        const text = processManager.log.read(size);
        new Uint8Array(sharedBuffer, 8).set(text);
        result[0] = text.length;
      }
      if (type === klogType.CLEAR || type === klogType.READ_CLEAR)
        processManager.log.clear();

      Atomics.store(lck, 0, constants.WASI_ESUCCESS);
      Atomics.notify(lck, 0);
      break;
    }
    case "proc_exit": {
      if (processManager.processInfos[processId].env["DEBUG"] === "1") {
        console.log(
          `%c [dbg (%c${processName}:${processId}%c)] %c exited with result code ${data}`,
          "background:black; color: white;",
          "background:black; color:yellow;",
          "background: black; color:white;",
          "background:default; color: default;"
        );
      }

      await processManager.terminateProcess(processId, data);
      break;
    }
    case "thread_exit": {
      processManager.terminateThread(processId);
      break;
    }
    case "chdir": {
      const { dir, sharedBuffer } = data as ChdirArgs;
      const lock = new Int32Array(sharedBuffer, 0, 1);

      const currentCwd = processManager.processInfos[processId].cwd ?? DEFAULT_WORK_DIR;
      const newCwd = realpath(dir, currentCwd);
      processManager.processInfos[processId].cwd = newCwd;

      Atomics.store(lock, 0, 0);
      Atomics.notify(lock, 0);
      break;
    }
    case "getcwd": {
      const { bufLen, sharedBuffer } = data as GetCwdArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const cwdLen = new Uint32Array(sharedBuffer, 4, 1);
      const cwd = new Uint8Array(sharedBuffer, 8, bufLen);

      let err = constants.WASI_ESUCCESS;
      const cwdPath = processManager.processInfos[processId].cwd;
      if (bufLen < cwdPath.length) {
        cwdLen[0] = bufLen;
        err = constants.WASI_ENOBUFS;
      } else {
        cwdLen[0] = cwdPath.length;
        cwd.set(new TextEncoder().encode(cwdPath), 0);
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "isatty": {
      const { sharedBuffer, fd } = data as IsAttyArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const isatty = new Int32Array(sharedBuffer, 4, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) !== undefined) {
        isatty[0] = Number(fds.getDesc(fd).isatty());
        err = constants.WASI_ESUCCESS;
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "getpid": {
      const { sharedBuffer } = data as GetPidArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const pid = new Int32Array(sharedBuffer, 4, 1);

      pid[0] = processManager.processInfos[processId].id;

      Atomics.store(lck, 0, constants.WASI_ESUCCESS);
      Atomics.notify(lck, 0);
      break;
    }
    case "set_env": {
      const { key, value, sharedBuffer } = data as SetEnvArgs;
      const lock = new Int32Array(sharedBuffer, 0, 1);
      processManager.processInfos[processId].env[key] = value;

      Atomics.store(lock, 0, 0);
      Atomics.notify(lock, 0);
      break;
    }
    case "set_echo": {
      const { shouldEcho, sharedBuffer } = data as SetEchoArgs;
      const lock = new Int32Array(sharedBuffer, 0, 1);
      // TODO: should this be simply $ECHO env variable?
      processManager.processInfos[processId].shouldEcho = shouldEcho === "1";

      Atomics.store(lock, 0, 0);
      Atomics.notify(lock, 0);
      break;
    }
    case "spawn": {
      const { path, args, env, sharedBuffer, background, redirects, argv0, ignoredSignals, exec, pgid, foreground, session } =
        data as SpawnArgs;
      const parentLck = new Int32Array(sharedBuffer, 0, 1);
      const childPID = new Int32Array(sharedBuffer, 4, 1);
      childPID[0] = -1;
      args.splice(0, 0, argv0 ?? path.split("/").pop());

      let exit_staus = constants.EXIT_SUCCESS;

      // replace child's descriptor table with shallow copy of parent's
      // TODO: implement cloexec
      const fds = processManager.processInfos[processId].fds.clone();

      for (
        let i = 0;
        i < redirects.length && exit_staus == constants.EXIT_SUCCESS;
        i++
      ) {
        const redirect = redirects[i];
        const type = redirect.type;
        const fd_dst = redirect.fd_dst;
        switch (type) {
          case constants.WASI_EXT_REDIRECT_TYPE_READ:
          case constants.WASI_EXT_REDIRECT_TYPE_WRITE:
          case constants.WASI_EXT_REDIRECT_TYPE_APPEND:
          case constants.WASI_EXT_REDIRECT_TYPE_READWRITE: {
            const path = redirect.path;
            let openFlags = constants.WASI_O_CREAT;
            let fdFlags = 0;
            let fdRights = 0n;

            switch (type) {
              case constants.WASI_EXT_REDIRECT_TYPE_READ: {
                openFlags = 0;
                fdRights |= constants.WASI_EXT_RIGHTS_STDIN;
                break;
              }
              case constants.WASI_EXT_REDIRECT_TYPE_WRITE: {
                openFlags |= constants.WASI_O_TRUNC;
                fdRights |= constants.WASI_EXT_RIGHTS_STDOUT;
                break;
              }
              case constants.WASI_EXT_REDIRECT_TYPE_APPEND: {
                fdFlags |= constants.WASI_FDFLAG_APPEND;
                fdRights |= constants.WASI_EXT_RIGHTS_STDOUT;
                break;
              }
              case constants.WASI_EXT_REDIRECT_TYPE_READWRITE: {
                fdRights |=
                  constants.WASI_EXT_RIGHTS_STDOUT | constants.WASI_EXT_RIGHTS_STDIN;
                break;
              }
              default: {
                exit_staus = constants.EXIT_FAILURE;
                console.log(
                  `Spawn: program should not enter here for redirect type ${redirect.type}.`
                );
                continue;
              }
            }

            const { desc, err } = await openFile(
              processManager,
              undefined,
              path,
              constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
              openFlags,
              fdFlags,
              fdRights,
              fdRights,
              processId
            );

            if (err !== constants.WASI_ESUCCESS) {
              console.log(`Spawn: cannot open file, error: ${err}`);
              exit_staus = constants.EXIT_FAILURE;
              break;
            }

            fds.getFdEntry(fd_dst)?.close();
            fds.setFd(fd_dst, new DescriptorEntry(desc));

            break;
          }
          case constants.WASI_EXT_REDIRECT_TYPE_PIPEIN:
          case constants.WASI_EXT_REDIRECT_TYPE_PIPEOUT:
          case constants.WASI_EXT_REDIRECT_TYPE_DUPLICATE: {
            if (fds.getDesc(redirect.fd_src) !== undefined) {
              fds.getFdEntry(fd_dst)?.close();
              fds.duplicateFd(redirect.fd_src, fd_dst);
            } else {
              console.log(
                `Spawn: cannot duplicate fd=${redirect.fd_src}, it is closed.`
              );
              exit_staus = constants.EXIT_FAILURE;
            }
            break;
          }
          case constants.WASI_EXT_REDIRECT_TYPE_CLOSE: {
            const entry = fds.getFdEntry(fd_dst);
            if (entry !== undefined) {
              entry.close();
              fds.freeFd(fd_dst);
            } else {
              console.log(
                `Spawn: cannot close fd=${redirect.fd_src}, it is already closed.`
              );
              exit_staus = constants.EXIT_FAILURE;
            }
            break;
          }
          default: {
            console.log(`Spawn: redirect type ${redirect.type} not found.`);
            exit_staus = constants.EXIT_FAILURE;
          }
        }
      }

      if (exit_staus != constants.EXIT_SUCCESS) {
        // Redirections failed
        Atomics.store(parentLck, 0, exit_staus);
        Atomics.notify(parentLck, 0);
        break;
      }

      // Check did SigInt come.
      // We can skip spawn child here and return to user space with appropriate exit code.
      let events = processManager.processInfos[processId].terminationNotifier;
      let sigintOccurred =
        events !== null
          ? events.obtainEvents(constants.WASI_EXT_EVENT_SIGINT) != 0
          : false;

      if (sigintOccurred) {
        await fds.tearDown();
        Atomics.store(parentLck, 0, constants.EXIT_INTERRUPTED);
        Atomics.notify(parentLck, 0);
        break;
      }

      // The process ID is known in advance, store it even if spawning fails so
      // that the parent can wait for the process and get its exit code
      Atomics.store(childPID, 0, processManager.nextProcessId);

      try {
        const spawned = processManager.spawnProcess(
          processId,
          background ? null : parentLck,
          path,
          fds,
          args,
          env,
          background,
          processManager.processInfos[processId].cwd,
        );
        // The process is already registered, but it is not running yet
        const child = processManager.processInfos[childPID[0]];
        if (ignoredSignals !== undefined && child !== undefined)
          child.ignoredSignals = ignoredSignals;
        if (background && child !== undefined) {
          if (session) {
            processManager.createSession(child.id);
            // Opening a terminal makes it the terminal of the session
            const stdin = fds.getDesc(0);
            if (stdin instanceof TerminalDescriptor)
              processManager.setControllingTerminal(child.id, stdin.terminal, true);
          }
          else if (pgid !== undefined)
            processManager.setProcessGroup(processId, child.id, pgid);
          const terminal = processManager.getTerminal(child.tty);
          if (foreground && terminal !== undefined)
            terminal.foregroundGroup = { pgid: child.pgid, owner: processId };
        }
        if (exec && !background && child !== undefined) {
          // The new program has its own copies of the descriptors
          const replaced = processManager.processInfos[processId];
          replaced.execChild = child.id;
          replaced.fds.tearDown();
          replaced.fds = new FdTable([]);
          processManager.sharedMemory.detachAll(processId);
          // The memory of the process is not needed anymore
          replaced.stopWorker();
          processManager.terminateThreads(replaced);
        }
        const id = await spawned;
        if (env["DEBUG"] === "1") {
          const newProcessName = path.split("/").slice(-1)[0];
          console.log(
            `%c [dbg (%c${newProcessName}:${id}%c)] %c spawned by ${processName}:${processId}`,
            "background:black; color: white;",
            "background:black; color:yellow;",
            "background: black; color:white;",
            "background:default; color: default;",
          );
        }
      } catch (_) {
        console.log("Failed spawning process");
      }
      if (background) {
        let exit_code = constants.EXIT_SUCCESS;
        // We have already spawned  background process, SigInt doesn't terminate it.
        // Wash should break execution of commands chain
        let sigintOccurred =
          events !== null
            ? events.obtainEvents(constants.WASI_EXT_EVENT_SIGINT) != 0
            : false;
        if (sigintOccurred) {
          exit_code = constants.EXIT_INTERRUPTED;
        }

        Atomics.store(parentLck, 0, exit_code);
        Atomics.notify(parentLck, 0);
      }

      break;
    }
    case "fd_prestat_get": {
      const { sharedBuffer, fd } = data as FdPrestatGetArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const nameLen = new Int32Array(sharedBuffer, 4, 1);
      const preopenType = new Uint8Array(sharedBuffer, 8, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      const desc = fds.getDesc(fd);
      if (
        fd > 2 &&
        fd < 4 &&
        desc?.getFdstat().fs_filetype === constants.WASI_FILETYPE_DIRECTORY
      ) {
        preopenType[0] = constants.WASI_PREOPENTYPE_DIR;
        nameLen[0] = basename(desc.getPath()).length;
        err = constants.WASI_ESUCCESS;
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "path_symlink": {
      const { sharedBuffer, targetPath, linkFd, linkPath } =
        data as PathSymlinkArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      const { fds } = processManager.processInfos[processId];
      let err;
      if (fds.getDesc(linkFd) === undefined) {
        err = constants.WASI_EBADF;
      } else {
        err = await processManager.filesystem.addSymlink(
          targetPath,
          linkPath,
          fds.getDesc(linkFd),
          processId
        );
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "path_link": {
      const { sharedBuffer, oldFd } = data as PathLinkArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      // No filesystem has hard links. Programs then rename or copy the file.
      const { fds } = processManager.processInfos[processId];
      const err =
        fds.getDesc(oldFd) !== undefined
          ? constants.WASI_EPERM
          : constants.WASI_EBADF;

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "path_readlink": {
      const { sharedBuffer, fd, path, bufferLen } = data as PathReadlinkArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const bufferUsed = new Int32Array(sharedBuffer, 4, 1);
      const buffer = new Uint8Array(sharedBuffer, 8, bufferLen);

      let err = constants.WASI_ESUCCESS;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) !== undefined) {
        let __path;
        ({ err, path: __path } = await processManager.filesystem.readLink(
          fds.getDesc(fd),
          path,
          processId
        ));
        if (err === constants.WASI_ESUCCESS) {
          if (__path.length > bufferLen) {
            bufferUsed[0] = bufferLen;
          } else {
            buffer.set(new TextEncoder().encode(__path), 0);
            bufferUsed[0] = __path.length;
          }
        } else {
          err = constants.WASI_EINVAL;
        }
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "fd_prestat_dir_name": {
      const { sharedBuffer, fd, pathLen } = data as FdPrestatDirNameArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const path = new Uint8Array(sharedBuffer, 4, pathLen);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) !== undefined) {
        path.set(
          new TextEncoder().encode(basename(fds.getDesc(fd).getPath())),
          0
        );
        err = constants.WASI_ESUCCESS;
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "fd_pwrite":
    case "fd_write": {
      const { sharedBuffer, fd, size, offset } = data as FdWriteArgs;

      const lck = new Int32Array(sharedBuffer, 0, 1);
      const written = new Int32Array(sharedBuffer, 4, 1);

      const { fds } = processManager.processInfos[processId];
      let err;
      let ftype;
      if (fds.getDesc(fd) !== undefined) {
        const fdstat = fds.getDesc(fd).getFdstat();
        ftype = fdstat.fs_filetype;
        if (ftype === constants.WASI_FILETYPE_DIRECTORY) {
          err = constants.WASI_EISDIR;
        } else if (ftype === constants.WASI_FILETYPE_SYMBOLIC_LINK) {
          err = constants.WASI_EINVAL;
        } else if (
          (fdstat.fs_rights_base & constants.WASI_RIGHT_FD_WRITE) ===
          0n
        ) {
          err = constants.WASI_EACCES;
        } else if (offset < 0n) {
          err = constants.WASI_EINVAL;
        } else {
          // Descriptors may keep the data, so it has to be copied
          const writeBuffer = new Uint8Array(size);
          writeBuffer.set(new Uint8Array(sharedBuffer, 8, size));

          const desc = fds.getDesc(fd);
          const __res =
            offset === undefined
              ? await processManager.interruptible(
                  processId,
                  () => desc.write(writeBuffer.buffer, processId),
                  () => desc.interrupt(processId)
                )
              : await desc.pwrite(writeBuffer.buffer, offset);
          err = __res.err;
          written[0] = Number(__res.written);
          if (written[0] > 0) notifyDescriptor(desc, FileEvent.MODIFY);
        }
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_pread":
    case "fd_read": {
      const { sharedBuffer, fd, len, offset } = data as FdReadArgs;

      const { fds } = processManager.processInfos[processId];
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const readBuf = new Uint8Array(sharedBuffer, 8, len);
      let err;
      const readLen = new Int32Array(sharedBuffer, 4, 1);

      let fdstat;
      if (fds.getDesc(fd) === undefined) {
        err = constants.WASI_EBADF;
      } else {
        fdstat = fds.getDesc(fd).getFdstat();
        if ((fdstat.fs_rights_base & constants.WASI_RIGHT_FD_READ) == 0n) {
          err = constants.WASI_EACCES;
        } else if (fdstat.fs_filetype === constants.WASI_FILETYPE_DIRECTORY) {
          err = constants.WASI_EISDIR;
        } else if (
          fdstat.fs_filetype === constants.WASI_FILETYPE_SYMBOLIC_LINK
        ) {
          err = constants.WASI_EINVAL;
        } else {
          let res;
          const desc = fds.getDesc(fd);
          if (offset !== undefined) {
            res = await desc.pread(len, offset);
          } else {
            res = await processManager.interruptible(
              processId,
              () => desc.read(len, processId),
              () => desc.interrupt(processId)
            );
          }
          err = res.err;
          readBuf.set(new Uint8Array(res.buffer));
          readLen[0] = res.buffer.byteLength;
          if (readLen[0] > 0) notifyDescriptor(desc, FileEvent.ACCESS);
        }
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "path_open": {
      const {
        sharedBuffer,
        dirFd,
        path,
        lookupFlags,
        openFlags,
        fsRightsBase,
        fsRightsInheriting,
        fdFlags,
      } = data as PathOpenArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const openedFd = new Int32Array(sharedBuffer, 4, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(dirFd) !== undefined) {
        if (
          !(
            openFlags & constants.WASI_O_CREAT &&
            openFlags & constants.WASI_O_DIRECTORY
          )
        ) {
          let desc;
          ({ err, desc } = await openFile(
            processManager,
            fds.getDesc(dirFd),
            path,
            lookupFlags,
            openFlags,
            fdFlags,
            fsRightsBase,
            fsRightsInheriting,
            processId
          ));
          if (err === constants.WASI_ESUCCESS) {
            openedFd[0] = fds.addFile(desc);
          }
        } else {
          err = constants.WASI_EINVAL;
        }
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_close": {
      const { sharedBuffer, fd } = data as FdCloseArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) !== undefined) {
        await fds.getFdEntry(fd).close();
        fds.freeFd(fd);
        err = constants.WASI_ESUCCESS;
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "path_filestat_get":
    case "fd_filestat_get": {
      const { sharedBuffer, fd, path, lookupFlags } = data as FilestatGetArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const buf = new DataView(sharedBuffer, 4);

      let err = constants.WASI_ESUCCESS;

      const { fds } = processManager.processInfos[processId];
      let desc = fds.getDesc(fd);
      if (desc === undefined) {
        err = constants.WASI_EBADF;
      } else {
        let fdstat = desc.getFdstat();
        if (
          (path &&
            fdstat.fs_rights_base & constants.WASI_RIGHT_PATH_FILESTAT_GET) ||
          (!path &&
            fdstat.fs_rights_base & constants.WASI_RIGHT_FD_FILESTAT_GET)
        ) {
          let __desc;
          if (path !== undefined) {
            let res = await processManager.filesystem.openat(
              desc,
              path,
              lookupFlags,
              0,
              0,
              0n,
              0n,
              processId
            );
            err = res.err;
            if (res.err === constants.WASI_ESUCCESS) {
              __desc = res.desc;
            }
          } else {
            __desc = desc;
          }
          if (__desc !== undefined) {
            if (
              (path &&
                fdstat.fs_rights_base &
                constants.WASI_RIGHT_PATH_FILESTAT_GET) ||
              (!path &&
                fdstat.fs_rights_base & constants.WASI_RIGHT_FD_FILESTAT_GET)
            ) {
              if (err === constants.WASI_ESUCCESS) {
                let result = await __desc.getFilestat();
                if (result.err != constants.WASI_ESUCCESS) {
                  err = result.err;
                } else {
                  buf.setBigUint64(0, result.filestat.dev, true);
                  buf.setBigUint64(8, result.filestat.ino, true);
                  buf.setUint8(16, result.filestat.filetype);
                  buf.setBigUint64(24, result.filestat.nlink, true);
                  buf.setBigUint64(32, result.filestat.size, true);
                  buf.setBigUint64(40, result.filestat.atim, true);
                  buf.setBigUint64(48, result.filestat.mtim, true);
                  buf.setBigUint64(56, result.filestat.ctim, true);
                }
              }
            }

            if (path !== undefined)
              await __desc.close();
          }
        } else {
          err = constants.WASI_EACCES;
        }
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_seek": {
      const { sharedBuffer, fd, offset, whence } = data as FdSeekArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const filePos = new BigUint64Array(sharedBuffer, 8, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) === undefined) {
        err = constants.WASI_EBADF;
      } else {
        const fdstat = fds.getDesc(fd).getFdstat();
        if ((fdstat.fs_rights_base & constants.WASI_RIGHT_FD_SEEK) !== 0n) {
          if (fdstat.fs_filetype !== constants.WASI_FILETYPE_DIRECTORY) {
            const result = await fds.getDesc(fd).seek(offset, whence);
            filePos[0] = result.offset;
            err = result.err;
          } else {
            err = constants.WASI_EBADF;
          }
        } else {
          err = constants.WASI_EACCES;
        }
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_readdir": {
      const { sharedBuffer, fd, cookie, bufLen } = data as FdReaddirArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const bufUsed = new Uint32Array(sharedBuffer, 4, 1);
      const dataBuf = new DataView(sharedBuffer, 8, bufLen);
      let dataBufPtr = 0;

      let err;
      const { fds } = processManager.processInfos[processId];
      if (
        fds.getDesc(fd) !== undefined &&
        fds.getDesc(fd).getFdstat().fs_filetype ===
        constants.WASI_FILETYPE_DIRECTORY
      ) {
        let entries = (await fds.getDesc(fd).readdir(cookie === 0n)).dirents;
        for (let i = Number(cookie); i < entries.length; i += 1) {
          const entry = entries[i];
          const nameBuf = new TextEncoder().encode(entry.name);

          // TODO: check if these breaks can lead to null byte runtime errors
          if (dataBufPtr + 8 > bufLen) {
            dataBufPtr += 8;
            break;
          }
          dataBuf.setBigUint64(dataBufPtr, BigInt(i + 1), true);
          dataBufPtr += 8;

          if (dataBufPtr + 8 >= bufLen) {
            dataBufPtr += 8;
            break;
          }
          dataBuf.setBigUint64(dataBufPtr, entry.d_ino, true);
          dataBufPtr += 8;

          if (dataBufPtr + 4 >= bufLen) {
            dataBufPtr += 4;
            break;
          }
          dataBuf.setUint32(dataBufPtr, nameBuf.byteLength, true);
          dataBufPtr += 4;

          if (dataBufPtr + 4 >= bufLen) {
            dataBufPtr += 4;
            break;
          }
          dataBuf.setUint8(dataBufPtr, entry.d_type);
          dataBufPtr += 4; // uint8 + padding

          // check if name will fit
          if (dataBufPtr + nameBuf.byteLength > bufLen) {
            dataBufPtr += nameBuf.byteLength;
            break;
          }
          const dataBuf8 = new Uint8Array(sharedBuffer, 8);
          dataBuf8.set(nameBuf, dataBufPtr);
          dataBufPtr += nameBuf.byteLength;
        }
        bufUsed[0] = dataBufPtr > bufLen ? bufLen : dataBufPtr;
        err = constants.WASI_ESUCCESS;
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "path_unlink_file":
    case "path_remove_directory": {
      // path_unlink_file and path_remove_directory are handled the same way
      const { sharedBuffer, fd, path } = data as PathRemoveEntryArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) !== undefined) {
        err = await processManager.filesystem.removeEntry(
          path,
          action !== "path_unlink_file",
          fds.getDesc(fd),
          processId
        );
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "path_create_directory": {
      const { sharedBuffer, fd, path } = data as PathCreateDirectoryArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      if (fds.getDesc(fd) !== undefined) {
        err = await processManager.filesystem.createDir(
          path,
          fds.getDesc(fd),
          processId
        );
      } else {
        err = constants.WASI_EBADF;
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_fdstat_get": {
      const { sharedBuffer, fd } = data as FdFdstatGetArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const fileType = new Uint8Array(sharedBuffer, 4, 1);
      const rightsBase = new BigUint64Array(sharedBuffer, 8, 1);
      const rightsInheriting = new BigUint64Array(sharedBuffer, 16, 1);
      const fdFlags = new Uint8Array(sharedBuffer, 24, 1);

      let err;
      const { fds } = processManager.processInfos[processId];
      let fdEntry = fds.getFdEntry(fd);
      if (fdEntry !== undefined) {
        const fdstat = fdEntry.desc.getFdstat();
        fileType[0] = fdstat.fs_filetype;
        fdFlags[0] = fdstat.fs_flags | fdEntry.fdFlags;
        rightsBase[0] = fdstat.fs_rights_base;
        rightsInheriting[0] = fdstat.fs_rights_inheriting;
        err = constants.WASI_ESUCCESS;
      } else {
        err = constants.WASI_EBADF;
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "path_rename": {
      const { sharedBuffer, oldFd, oldPath, newFd, newPath } =
        data as PathRenameArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const { fds } = processManager.processInfos[processId];

      let err = await processManager.filesystem.move(
        fds.getDesc(oldFd),
        oldPath,
        fds.getDesc(newFd),
        newPath,
        processId
      );

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_tell": {
      const { sharedBuffer, fd } = data as FdTellArgs;
      const offset = new BigInt64Array(sharedBuffer, 0, 1);
      const lck = new Int32Array(sharedBuffer, 8, 1);

      const { fds } = processManager.processInfos[processId];
      let err;
      if (fds.getDesc(fd) !== undefined) {
        let fdstat = fds.getDesc(fd).getFdstat();
        if ((fdstat.fs_rights_base & constants.WASI_RIGHT_FD_TELL) !== 0n) {
          if (
            fdstat.fs_filetype === constants.WASI_FILETYPE_REGULAR_FILE ||
            fdstat.fs_filetype === constants.WASI_FILETYPE_SYMBOLIC_LINK
          ) {
            const result = await fds.getDesc(fd).seek(0n, constants.WASI_WHENCE_CUR);
            offset[0] = BigInt(result.offset);
            err = result.err;
          } else {
            err = constants.WASI_EBADF;
          }
        } else {
          err = constants.WASI_EACCES;
        }
      } else {
        err = constants.WASI_EBADF;
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "path_filestat_set_times":
    case "fd_filestat_set_times": {
      const { sharedBuffer, st_atim, flags, st_mtim, fst_flags, fd, path } =
        data as FilestatSetTimesArgs;

      let err = constants.WASI_EBADF;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      const { fds } = processManager.processInfos[processId];
      let desc = fds.getDesc(fd);
      if (desc && path !== undefined) {
        const res = await processManager.filesystem.openat(
          desc,
          path,
          flags,
          0,
          0,
          // It is not going to be read or written
          constants.WASI_RIGHT_FD_FILESTAT_SET_TIMES,
          0n,
          processId
        );
        desc = res.desc;
        err = res.err;
      }

      if (desc) {
        let fdstat = desc.getFdstat();
        if (
          !(fdstat.fs_rights_base & constants.WASI_RIGHT_FD_FILESTAT_SET_TIMES)
        ) {
          err = constants.WASI_EACCES;
        } else {
          if (
            !(
              ((fst_flags & constants.WASI_FSTFLAGS_ATIM_NOW) !== 0 &&
                (fst_flags & constants.WASI_FSTFLAGS_ATIM) !== 0) ||
              ((fst_flags & constants.WASI_FSTFLAGS_MTIM_NOW) !== 0 &&
                (fst_flags & constants.WASI_FSTFLAGS_MTIM) !== 0)
            )
          ) {
            let __mtim, __atim;
            if ((fst_flags & constants.WASI_FSTFLAGS_ATIM) !== 0) {
              __atim = st_atim;
            } else if ((fst_flags & constants.WASI_FSTFLAGS_ATIM_NOW) !== 0) {
              __atim = msToNs(Date.now());
            }
            if ((fst_flags & constants.WASI_FSTFLAGS_MTIM) !== 0) {
              __mtim = st_mtim;
            } else if ((fst_flags & constants.WASI_FSTFLAGS_MTIM_NOW) !== 0) {
              __mtim = msToNs(Date.now());
            }
            err = await desc.setFilestatTimes(__atim, __mtim);
            if (err === constants.WASI_ESUCCESS) notifyDescriptor(desc, FileEvent.ATTRIB);
          } else {
            err = constants.WASI_EINVAL;
          }
        }
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);

      break;
    }
    case "fd_fdstat_set_flags": {
      const { sharedBuffer, fd, flags } = data as FdFdstatSetFlagsArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const { fds } = processManager.processInfos[processId];

      let err = constants.WASI_ESUCCESS;
      let fdEntry = fds.getFdEntry(fd);

      if (fdEntry === undefined) {
        err = constants.WASI_EBADF;
      } else {
        if ((flags & constants.WASI_EXT_FDFLAG_CTRL_BIT) === 0) {
          // Manipulate standard flags only
          let newFlags = flags & constants.WASI_STD_FDFLAG_MASK;
          err = await fdEntry.desc.setFdstatFlags(newFlags);
        } else {
          // Control bit is set, manipulate flags not covered by WASI only
          fdEntry.fdFlags = flags & constants.WASI_EXT_FDFLAG_MASK;
        }
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);

      break;
    }
    case "fd_renumber": {
      const { sharedBuffer, fd, newFd } = data as FdRenumberArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const { fds } = processManager.processInfos[processId];

      let err = constants.WASI_ESUCCESS;
      let srcEntry = fds.getFdEntry(fd);
      let dstEntry = fds.getFdEntry(newFd);

      if (srcEntry === undefined) {
        err = constants.WASI_EBADF;
      } else {
        if (dstEntry !== undefined) {
          // ignore close errors
          await dstEntry.close();
          fds.freeFd(newFd);
        }
        fds.duplicateFd(fd, newFd);
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);

      break;
    }
    case "poll_oneoff": {
      const { sharedBuffer, subs, eventBuf } = data as PollOneoffArgs;
      const lock = new Int32Array(sharedBuffer, 0, 2);

      const { fds } = processManager.processInfos[processId];

      let __events: PollEvent[] = [];
      let interrupt: () => void;
      const start = performance.now();
      const waitForEvents = async () => {
        const interrupted = new Promise<void>((resolve) => {
          interrupt = resolve;
        });
        const elapsed = msToNs(performance.now() - start);
        // Subscriptions of a restarted wait may still add events to the old array
        const attempt: PollEvent[] = [];
        __events = attempt;
        await Promise.any([interrupted, ...
        subs.map((sub) => {
          let __subPromise;
          switch (sub.eventType) {
            case constants.WASI_EVENTTYPE_CLOCK:
              __subPromise = new Promise(
                (resolve: (event: PollEvent) => void) => {
                  setTimeout(() => {
                    resolve({
                      userdata: sub.userdata,
                      error: constants.WASI_ESUCCESS,
                      eventType: sub.eventType,
                      nbytes: 0n,
                    });
                  }, nsToTimerDelay(
                    remainingTime((sub.event as ClockSub).timeout, true, elapsed)
                  ));
                }
              );
              break;

            case constants.WASI_EVENTTYPE_FD_WRITE:
            case constants.WASI_EVENTTYPE_FD_READ: {
              const fd = (__subPromise = fds.getDesc(
                (sub.event as FdReadWriteSub).fd
              ));
              if (fd === undefined) {
                __subPromise = Promise.resolve({
                  userdata: sub.userdata,
                  error: constants.WASI_EBADF,
                  eventType: sub.eventType,
                  nbytes: 0n,
                });
              } else {
                __subPromise = fd.addPollSub(
                  sub.userdata,
                  sub.eventType,
                  processId
                );
              }
              break;
            }

            default:
              __subPromise = new Promise(
                (resolve: (event: PollEvent) => void) => {
                  resolve({
                    userdata: sub.userdata,
                    // TODO: Should this be EINVAL?
                    error: constants.WASI_EINVAL,
                    eventType: sub.eventType,
                    nbytes: 0n,
                  });
                }
              );
          }
          return __subPromise.then((event: PollEvent) => attempt.push(event));
        })
        ]);
        return {
          err:
            attempt.length > 0 ? constants.WASI_ESUCCESS : constants.WASI_EINTR,
        };
      };
      const { err } = await processManager.interruptible(
        processId,
        waitForEvents,
        () => interrupt()
      );

      const eventBufView = new DataView(eventBuf, 0);
      let nOccured = __events.length;
      let offset = 0;
      __events.forEach((event) => {
        eventBufView.setBigUint64(offset, event.userdata, true);
        offset += 8;

        eventBufView.setUint16(offset, event.error, true);
        offset += 2;

        eventBufView.setUint8(offset, event.eventType);
        offset += 6;

        eventBufView.setBigUint64(offset, event.nbytes, true);
        offset += 8;
        // TODO: event flags
        offset += 8;
      });

      Atomics.store(lock, 1, nOccured);
      Atomics.store(lock, 0, err);
      Atomics.notify(lock, 0);

      break;
    }
    case "event_source_fd": {
      const { sharedBuffer, eventMask } = data as EventSourceArgs;

      const lck = new Int32Array(sharedBuffer, 0, 1);
      const fileDescriptor = new Int32Array(sharedBuffer, 4, 1);

      let eventSource = new EventSource(
        0,
        constants.WASI_RIGHTS_ALL,
        constants.WASI_RIGHTS_ALL,
        eventMask
      );

      let fds = processManager.processInfos[processId].fds;
      var fd = fds.addFile(eventSource);
      fds.fdt[fd].fdFlags = constants.WASI_EXT_FDFLAG_CLOEXEC;

      Atomics.store(fileDescriptor, 0, fd);
      Atomics.store(lck, 0, 0);
      Atomics.notify(lck, 0);

      break;
    }
    case "attach_sigint": {
      const { sharedBuffer, fd } = data as AttachSigIntArgs;

      const stat = processManager.attachSigint(fd, processId);

      const lck = new Int32Array(sharedBuffer, 0, 1);
      Atomics.store(lck, 0, stat);
      Atomics.notify(lck, 0);

      break;
    }
    case "clean_inodes": {
      // This syscall removes indexedDB entries that don't correspond to any file or directory
      // TODO: this should be fsa filesystem ioctl rather than syscall
      const { sharedBuffer } = data as CleanInodesArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      await Promise.all(
        Object.values(processManager.filesystem.getMounts()).map(async (fs) => {
          if (fs instanceof FsaFilesystem) (fs as FsaFilesystem).cleanup();
        })
      );

      Atomics.store(lck, 0, 0);
      Atomics.notify(lck, 0);
      break;
    }
    case "kill": {
      const { sharedBuffer, processId, signalNumber } = data as KillArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      const [caller] = event.data;

      // Negative ID denotes a process group, -1 stands for all processes
      let targets = [processId];
      if (processId === -1) targets = processManager.otherProcesses(caller);
      else if (processId < 0)
        targets = processManager.processesInGroup(-processId);
      targets = targets.filter((id) => processManager.processInfos[id]);

      let exitStatus = constants.WASI_ESRCH;
      for (const target of targets) {
        // Terminating one process of a group may terminate others as well
        const err = processManager.sendSignal(target, signalNumber);
        if (err !== constants.WASI_ESRCH) exitStatus = err;
      }

      // The process might have stopped itself
      await processManager.whenContinued(caller);

      Atomics.store(lck, 0, exitStatus);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_sync": {
      const { sharedBuffer, fd } = data as FdSyncArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      const desc = processManager.processInfos[processId].fds.getDesc(fd);
      const err =
        desc === undefined
          ? constants.WASI_EBADF
          : ((await desc.sync?.()) ?? constants.WASI_ESUCCESS);

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "fd_filestat_set_size": {
      const { sharedBuffer, fd, size } = data as FilestatSetSizeArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      const desc = processManager.processInfos[processId].fds.getDesc(fd);

      let err;
      if (desc === undefined) {
        err = constants.WASI_EBADF;
      } else {
        const { fs_filetype, fs_rights_base } = desc.getFdstat();
        if (
          size < 0n ||
          fs_filetype !== constants.WASI_FILETYPE_REGULAR_FILE ||
          (fs_rights_base & constants.WASI_RIGHT_FD_WRITE) === 0n
        )
          err = constants.WASI_EINVAL;
        else {
          err = await desc.truncate(size);
          if (err === constants.WASI_ESUCCESS) notifyDescriptor(desc, FileEvent.MODIFY);
        }
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "setpgid": {
      const { sharedBuffer, pid, pgid } = data as SetpgidArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      Atomics.store(lck, 0, processManager.setProcessGroup(processId, pid, pgid));
      Atomics.notify(lck, 0);
      break;
    }
    case "fork": {
      const { sharedBuffer, memory, arg } = data as ForkArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const pid = new Int32Array(sharedBuffer, 4, 1);

      pid[0] = processManager.forkProcess(processId, memory, arg);
      Atomics.store(lck, 0, constants.WASI_ESUCCESS);
      Atomics.notify(lck, 0);
      break;
    }
    case "shmget": {
      const { sharedBuffer, key, size, flags } = data as ShmgetArgs;
      const lck = new Int32Array(sharedBuffer, 0, 2);
      const { err, id = 0 } = processManager.sharedMemory.get(key, size, flags, processId);
      lck[1] = id;
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "shmctl": {
      const { sharedBuffer, id, isRemoval } = data as ShmctlArgs;
      const lck = new Int32Array(sharedBuffer);
      const { sharedMemory } = processManager;
      const { err, fields = [] } = isRemoval
        ? { err: sharedMemory.remove(id) }
        : sharedMemory.status(id);
      lck.set(fields, 1);
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "shmat": {
      const { sharedBuffer, id, address, isReadOnly } = data as ShmatArgs;
      const lck = new Int32Array(sharedBuffer);
      const { err, attachment } = processManager.sharedMemory.attach(
        processId,
        id,
        address,
        isReadOnly
      );
      if (attachment !== undefined) lck.set([attachment.offset, attachment.size], 1);
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "shmdt": {
      const { sharedBuffer, address } = data as ShmdtArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      Atomics.store(lck, 0, processManager.sharedMemory.detach(processId, address));
      Atomics.notify(lck, 0);
      break;
    }
    case "setsid": {
      const { sharedBuffer } = data as SetsidArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      Atomics.store(lck, 0, processManager.createSession(processId));
      Atomics.notify(lck, 0);
      break;
    }
    case "getpgid": {
      const { sharedBuffer, pid } = data as GetpgidArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const result = new Int32Array(sharedBuffer, 4, 1);

      const process = processManager.processInfos[pid === 0 ? processId : pid];
      if (process !== undefined) result[0] = process.pgid;

      Atomics.store(
        lck,
        0,
        process !== undefined ? constants.WASI_ESUCCESS : constants.WASI_ESRCH
      );
      Atomics.notify(lck, 0);
      break;
    }
    case "signal_actions": {
      const { sharedBuffer, caught, ignored } = data as SignalActionsArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const previous = new Uint32Array(sharedBuffer, 4, 2);

      const process = processManager.processInfos[processId];
      previous[0] = process.caughtSignals;
      previous[1] = process.ignoredSignals;
      if (caught !== undefined) process.caughtSignals = caught;
      if (ignored !== undefined) process.ignoredSignals = ignored;

      Atomics.store(lck, 0, constants.WASI_ESUCCESS);
      Atomics.notify(lck, 0);
      break;
    }
    case "take_signals": {
      const { sharedBuffer, wait } = data as TakeSignalsArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      new Uint32Array(sharedBuffer, 4, 1)[0] = await processManager.takeSignals(
        processId,
        wait
      );

      Atomics.store(lck, 0, constants.WASI_ESUCCESS);
      Atomics.notify(lck, 0);
      break;
    }
    case "set_timer": {
      const { sharedBuffer, value, interval } = data as SetTimerArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const previous = new Uint32Array(sharedBuffer, 4, 2);

      const timer = processManager.getTimer(processId);
      previous[0] = timer.value;
      previous[1] = timer.interval;
      if (value !== undefined)
        processManager.setTimer(processId, value, interval ?? 0);

      Atomics.store(lck, 0, constants.WASI_ESUCCESS);
      Atomics.notify(lck, 0);
      break;
    }
    case "waitpid": {
      const { sharedBuffer, pid, options } = data as WaitpidArgs;

      const lck = new Int32Array(sharedBuffer, 0, 1);
      const result = new Int32Array(sharedBuffer, 4, 4);

      const { err, child } = await processManager.interruptible(
        threadId,
        () => processManager.waitForChild(processId, pid, options),
        () => processManager.interruptWaits(processId)
      );

      result[0] = child?.pid ?? 0;
      result[1] = child?.exitCode ?? 0;
      result[2] = child?.signal ?? 0;
      result[3] = child?.state ?? constants.WASI_EXT_CHILD_TERMINATED;

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "ioctl": {
      const { sharedBuffer, fd, command, type } = data as IoctlArgs;

      const lck = new Int32Array(sharedBuffer, 0, 1);
      const argBuffer = new Uint8Array(sharedBuffer, 4);

      const { fds } = processManager.processInfos[processId];
      let desc = fds.getDesc(fd);

      if (desc === undefined) {
        Atomics.store(lck, 0, constants.WASI_EBADF);
        Atomics.notify(lck, 0);
        break;
      }

      const err = await desc.ioctl(command, argBuffer, processId, type);

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "mount": {
      const {
        sharedBuffer,
        sourceFd,
        sourcePath,
        targetFd,
        targetPath,
        filesystemType,
        mountFlags,
        data: data_,
      } = data as MountArgs;

      let err = constants.WASI_ESUCCESS;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      const { fds } = processManager.processInfos[processId];
      let sourceDesc = undefined;

      if (sourceFd >= 0) {
        sourceDesc = fds.getDesc(sourceFd);
        if (sourceDesc === undefined) err = constants.WASI_EBADF;
      }

      let targetDesc = undefined;
      if (targetFd >= 0) {
        targetDesc = fds.getDesc(targetFd);
        if (targetDesc === undefined) err = constants.WASI_EBADF;
      }

      let opts: Record<string, string> = {};
      for (const opt of data_.split(",")) {
        if (opt === "") continue;

        const split = opt.split("=");

        if (split.length !== 2) {
          err = constants.WASI_EINVAL;
          break;
        }

        opts[split[0]] = split[1];
      }

      if (err === constants.WASI_ESUCCESS) {
        err = await processManager.filesystem.addMount(
          sourceDesc,
          sourcePath,
          targetDesc,
          targetPath,
          filesystemType,
          mountFlags,
          opts,
          processId
        );
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "umount": {
      const { sharedBuffer, path } = data as UmountArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      Atomics.store(lck, 0, processManager.filesystem.removeMount(path));
      Atomics.notify(lck, 0);
      break;
    }
    case "socket": {
      const args = data as SocketArgs;
      const lck = new Int32Array(args.sharedBuffer, 0, 1);
      const { err, result } = await socketCall(processManager, processId, args);

      // The process can be terminated while it waits
      new Int32Array(args.sharedBuffer, 4).set(result ?? []);
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "inotify": {
      const args = data as InotifyArgs;
      const lck = new Int32Array(args.sharedBuffer, 0, 1);
      const { err, result } = await inotifyCall(processManager, processId, args);

      new Int32Array(args.sharedBuffer, 4)[0] = result ?? -1;
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "mknod": {
      const { sharedBuffer, path, dev } = data as MknodArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);

      Atomics.store(lck, 0, await processManager.filesystem.mknodat(undefined, path, dev, processId));
      Atomics.notify(lck, 0);

      break;
    }
    case "statfs": {
      const { sharedBuffer, path } = data as StatfsArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const sizes = new BigUint64Array(sharedBuffer, 8, 2);

      const { total, used } = processManager.getMemory();
      const { err, space } = await processManager.filesystem.getSpace(
        path,
        total - used,
        processId
      );
      if (space !== undefined) {
        sizes[0] = BigInt(Math.floor(space.total));
        sizes[1] = BigInt(Math.floor(space.free));
      }

      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }
    case "uname": {
      const { sharedBuffer, bufLen, nameType } = data as UnameArgs;
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const nameLen = new Uint32Array(sharedBuffer, 4, 1);
      const name = new Uint8Array(sharedBuffer, 8, bufLen);

      let err = constants.WASI_ESUCCESS;
      let nameVal = "";
      let invalidType = false;
      switch (nameType) {
        case UnameNameType.Href:
          nameVal = window.location.href;
          break;
        case UnameNameType.Protocol:
          nameVal = window.location.protocol;
          break;
        case UnameNameType.Host:
          nameVal = window.location.host;
          break;
        case UnameNameType.Port:
          nameVal = window.location.port;
          break;
        case UnameNameType.Pathname:
          nameVal = window.location.pathname;
          break;
        case UnameNameType.Search:
          nameVal = window.location.search;
          break;
        case UnameNameType.Hash:
          nameVal = window.location.hash;
          break;
        case UnameNameType.Origin:
          nameVal = window.location.origin;
          break;
        case UnameNameType.UserAgent:
          nameVal = window.navigator.userAgent;
          break;
        default:
          invalidType = true;
          break;
      }

      if (invalidType) {
        nameLen[0] = 0;
        err = constants.WASI_EINVAL;
      } else if (bufLen < nameVal.length) {
        nameLen[0] = bufLen;
        err = constants.WASI_ENOBUFS;
      } else {
        nameLen[0] = nameVal.length;
        name.set(new TextEncoder().encode(nameVal), 0);
      }
      Atomics.store(lck, 0, err);
      Atomics.notify(lck, 0);
      break;
    }

    case "thread-spawn": {
      const { sharedBuffer, processMemory, startArgsPtr } = data as ThreadSpawnArgs; 
      const lck = new Int32Array(sharedBuffer, 0, 1);
      const tid = await processManager.spawnThread(processId, processMemory, startArgsPtr);

      Atomics.store(lck, 0, tid);
      Atomics.notify(lck, 0);
      break;
    }

    default: {
      throw new Error(`Unhandled syscall: ${action}`);
    }
  }
}
