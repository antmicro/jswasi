// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";
// import * as termios from "./termios.js";
import {
  TerminalDriver,
  AbstractTermiosTerminal,
  Winsize,
  ioctlRequests,
} from "./terminal.js";
import * as termios from "./termios.js";
import {
  DEFAULT_ENV,
  DEFAULT_WORK_DIR,
  DescriptorEntry,
  FdTable,
} from "../../../process-manager.js";
import { Fdflags, Rights, Descriptor } from "../../filesystem.js";
import { UserData, EventType, PollEvent } from "../../../types.js";
import * as constants from "../../../constants.js";
import { initFilesystem } from "../../top-level-fs.js";
import { AbstractVirtualDeviceDescriptor } from "../devices/abstract-device-descriptor.js";
import ProcessManager from "../../../process-manager.js";

const DEFAULT_HTERM_TERMIOS: termios.Termios = {
  iFlag: termios.ICRNL | termios.IXON | termios.IXOFF,
  oFlag: termios.OPOST | termios.ONLCR,
  cFlag: termios.CS8 | termios.CREAD,
  lFlag:
    termios.ECHOK |
    termios.ECHOE |
    termios.ECHO |
    termios.IEXTEN |
    termios.ICANON |
    termios.ISIG,
  cc: termios.defaultControlChars(),
};

type InitDeviceArgs = {
  terminal: any;
};

export type InitDriverArgs = { processManager: ProcessManager };

class Hterm extends AbstractTermiosTerminal {
  constructor(public terminal: any) {
    super({ ...DEFAULT_HTERM_TERMIOS, cc: DEFAULT_HTERM_TERMIOS.cc.slice() });
    this.terminal.setInsertMode(
      (this.termios.lFlag & termios.ICANON) !== 0
    );
  }

  protected override printTerminal(data: string): void {
    this.terminal.io.print(data);
  }

  protected override moveCursorRight(shift: number): void {
    let __shift =
      shift >= this.driverBuffer.length - this.driverBufferCursor
        ? this.driverBuffer.length - this.driverBufferCursor
        : shift;

    if (__shift === 0) return;

    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      // CSI Ps C  Cursor Forward Ps Times (default = 1) (CUF)
      this.terminal.io.print(`\x1b[${__shift}C`);
    }
    this.driverBufferCursor += __shift;
  }

  protected override moveCursorLeft(shift: number): void {
    let __shift =
      shift >= this.driverBufferCursor ? this.driverBufferCursor : shift;

    if (__shift === 0) return;

    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      // CSI Ps D  Cursor Backward Ps Times (default = 1) (CUB)
      this.terminal.io.print(`\x1b[${__shift}D`);
    }
    this.driverBufferCursor -= __shift;
  }

  protected override removeFromCursorToLeft(toRemove: number): void {
    let __toRemove =
      toRemove >= this.driverBufferCursor ? this.driverBufferCursor : toRemove;

    if (__toRemove === 0) return;

    if ((this.termios.lFlag & termios.ECHO) !== 0) {
      this.terminal.cursorLeft(__toRemove);
      // CSI Ps P  Delete Ps Character(s) (default = 1) (DCH)
      this.terminal.io.print(`\x1b[${__toRemove}P`);
    }
    this.driverBuffer =
      this.driverBuffer.slice(0, this.driverBufferCursor - __toRemove) +
      this.driverBuffer.slice(this.driverBufferCursor);
    this.driverBufferCursor -= __toRemove;
  }


  public getScreenSize(): Winsize {
    let scrollPort = this.terminal.scrollPort_.getScreenSize();
    return {
      cellsWidth: this.terminal.screenSize.width,
      cellsHeight: this.terminal.screenSize.height,
      pxWidth: scrollPort.width,
      pxHeight: scrollPort.height,
    } as Winsize;
  }
}

export class HtermDeviceDriver implements TerminalDriver {
  private maxTty: number;
  private freedTerminals: number[];
  private processManager: ProcessManager;

  terminals: Record<number, Hterm>;

  async initDriver(args: Object): Promise<number> {
    const __args = args as InitDriverArgs;

    this.processManager = __args.processManager;
    this.terminals = {};
    this.freedTerminals = [];
    this.maxTty = 0;
    return constants.WASI_ESUCCESS;
  }

  private __initFsaDropImport(
    min: number,
    terminalContentWindow: Window,
    notifyDroppedFileSaved: (path: string, entryName: string) => void,
    processManager: ProcessManager
  ) {
    terminalContentWindow.addEventListener(
      "dragover",
      function handleDragOver(evt) {
        evt.stopPropagation();
        evt.preventDefault();
        evt.dataTransfer!.dropEffect = "copy";
      },
      false
    );

    const __this = this;
    terminalContentWindow.addEventListener("drop", async function (evt) {
      evt.stopPropagation();
      evt.preventDefault();
      const pwd =
        processManager.processInfos[__this.terminals[min].foregroundPid].cwd;

      await Promise.all(
        (Object.values(evt.dataTransfer!.items) || []).map(async (item) => {
          // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
          // @ts-ignore
          let handle = (await item.getAsFileSystemHandle())!;
          let path = `${pwd}/${handle.name}`;
          if (handle.kind === "file") {
            const stream = (
              await (handle as FileSystemFileHandle).getFile()
            ).stream();
            const result = await processManager.filesystem.open(
              path,
              constants.WASI_O_CREAT
            );
            if (result.err !== constants.WASI_ESUCCESS) {
              return;
            }
            const { err: __err, stream: writableStream } =
              await result.desc.writableStream();
            return new Promise<void>(async (resolve) => {
              // @ts-ignore
              await stream.pipeTo(writableStream);
              if (notifyDroppedFileSaved)
                notifyDroppedFileSaved(path, handle.name);
              resolve();
            });
          } else if (handle.kind === "directory") {
            // TODO: use some kind of uuid in mount point names
            const tmp_mount = `/tmp/temp_mount_${handle.name}`;
            await processManager.filesystem.createDir(tmp_mount);
            let { err, filesystem } = await initFilesystem("fsa", {
              dir: handle,
              keepMetadata: false,
            });
            if (err !== constants.WASI_ESUCCESS) {
              return;
            }
            await processManager.filesystem.addMountFs(tmp_mount, filesystem);
            // this process is spawned as a child of init, this isn't very elegant
            await processManager.spawnProcess(
              processManager.initPid, // parent_id
              null, // parent_lock
              "/usr/bin/wash",
              new FdTable({
                // TODO: replace with /dev/null once it is implemented
                0: undefined,
                1: undefined,
                2: undefined,
                3: new DescriptorEntry(
                  (
                    await processManager.filesystem.open("/")
                  ).desc
                ),
              }),
              [
                "/usr/bin/wash",
                "-c",
                `cp -r ${tmp_mount} ${path} ; umount ${tmp_mount}`,
              ],
              DEFAULT_ENV,
              false,
              DEFAULT_WORK_DIR
            );
          }
        })
      );
    });
  }

  private __initTerminal(terminal: any): Hterm {
    const __hterm = new Hterm(terminal);
    __hterm.terminal.onTerminalReady = () => {
      __hterm.terminal.installKeyboard();
      __hterm.terminal.keyboard.bindings.addBindings({
        "Ctrl-R": "PASS",
      });
    };
    const onTerminalInput = (data: string): void => {
      __hterm.processTerminalInput(this.processManager, data);
    };
    const io = __hterm.terminal.io.push();
    io.onVTKeystroke = onTerminalInput;
    io.sendString = onTerminalInput;

    // TODO: maybe save all output and rewrite it on adjusted size?
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    io.onTerminalResize = (_columns: number, _rows: number) => {
      for (const pid of this.processManager.foregroundProcesses(__hterm))
        this.processManager.publishEvent(constants.WASI_EXT_EVENT_WINCH, pid);
    };
    return __hterm;
  }

  async initDevice(args: Object): Promise<number> {
    const __args = args as InitDeviceArgs;
    let __ttyMin = this.freedTerminals.pop();

    if (!__ttyMin) {
      __ttyMin = this.maxTty++;
    }

    const __term = this.__initTerminal(__args.terminal);
    this.terminals[__ttyMin] = __term;
    this.__initFsaDropImport(
      __ttyMin,
      __args.terminal.div_.getElementsByTagName("iframe")[0].contentWindow!,
      () => {},
      this.processManager
    );
    return __ttyMin;
  }

  async teardownDevice(min: number): Promise<number> {
    if (this.terminals[min]) {
      delete this.terminals[min];
      this.freedTerminals.push(min);
      return constants.WASI_ESUCCESS;
    } else {
      return constants.WASI_ENOENT;
    }
  }

  async teardownDriver(): Promise<number> {
    return constants.WASI_ESUCCESS;
  }

  async getDesc(
    min: number,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev
  ): Promise<{ desc?: Descriptor; err: number }> {
    const __term = this.terminals[min];
    if (__term === undefined) {
      return {
        err: constants.WASI_ENODEV,
        desc: undefined,
      };
    }
    return {
      err: constants.WASI_ESUCCESS,
      desc: new VirtualHtermDescriptor(
        fs_flags,
        fs_rights_base,
        fs_rights_inheriting,
        ino,
        this.terminals[min],
        this.processManager
      ),
    };
  }

  // Auxiliary function to print uncaught exceptions to all terminals
  async wrapCallback(callback: () => Promise<void>) {
    try {
      await callback();
    } catch (e) {
      Object.values(this.terminals).forEach((terminal) => {
        terminal.terminal.io.println(
          `[ERROR] Unrecoverable kernel error: ${e}`
        );
      });
      throw e;
    }
  }
}

class VirtualHtermDescriptor extends AbstractVirtualDeviceDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    private hterm: Hterm,
    private processManager: ProcessManager
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino);
  }

  isatty(): boolean {
    return true;
  }

  override async write(
    buffer: ArrayBuffer
  ): Promise<{ err: number; written: bigint }> {
    const data = this.hterm.sendTerminalOutput(
      new TextDecoder().decode(buffer)
    );

    if (window.stdoutAttached) {
      window.buffer += data;
    }
    return { err: constants.WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }

  override async read(
    len: number,
    workerId: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    if (this.processManager.stopBackgroundReader(workerId, this.hterm))
      return { err: constants.WASI_EINTR, buffer: new ArrayBuffer(0) };

    if (this.hterm.dataForUser() > 0) {
      return {
        err: constants.WASI_ESUCCESS,
        buffer: this.hterm.readToUser(len),
      };
    } else if (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) {
      return {
        err: constants.WASI_EAGAIN,
        buffer: new ArrayBuffer(0),
      };
    } else {
      // Return custom promise which is resolved in onTerminalInput hterm callback
      return new Promise<{ err: number; buffer: ArrayBuffer }>((resolve) => {
        this.hterm.bufRequestQueue.push({
          len,
          pid: workerId,
          resolve,
        });
      });
    }
  }

  override interrupt(workerId: number): void {
    this.hterm.interruptReads(workerId);
  }

  override async ioctl(
    request: number,
    buf: Uint8Array,
    workerId?: number
  ): Promise<number> {
    let err = constants.WASI_ENOBUFS;

    switch (request) {
      case ioctlRequests.TCGETS: {
        if (buf.byteLength < termios.TERMIOS_SIZE) break;

        const view = new DataView(buf.buffer, buf.byteOffset, termios.TERMIOS_SIZE);

        view.setUint32(termios.C_IFLAG_OFFSET, this.hterm.termios.iFlag, true);
        view.setUint32(termios.C_OFLAG_OFFSET, this.hterm.termios.oFlag, true);
        view.setUint32(termios.C_CFLAG_OFFSET, this.hterm.termios.cFlag, true);
        view.setUint32(termios.C_LFLAG_OFFSET, this.hterm.termios.lFlag, true);
        view.setUint8(termios.C_LINE_OFFSET, 0);
        for (let i = 0; i < termios.NCCS; i++) {
          view.setUint8(termios.C_CC_OFFSET + i, this.hterm.termios.cc[i]);
        }
        view.setUint32(termios.ISPEED_OFFSET, termios.B38400, true);
        view.setUint32(termios.OSPEED_OFFSET, termios.B38400, true);

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TCSETS:
      case ioctlRequests.TCSETSW:
      case ioctlRequests.TCSETSF: {
        if (buf.byteLength < termios.TERMIOS_SIZE) break;

        const view = new DataView(buf.buffer, buf.byteOffset, termios.TERMIOS_SIZE);

        this.hterm.termios.iFlag = view.getUint32(termios.C_IFLAG_OFFSET, true);
        this.hterm.termios.oFlag = view.getUint32(termios.C_OFLAG_OFFSET, true);
        this.hterm.termios.cFlag = view.getUint32(termios.C_CFLAG_OFFSET, true);
        this.hterm.termios.lFlag = view.getUint32(termios.C_LFLAG_OFFSET, true);
        for (let i = 0; i < termios.NCCS; i++) {
          this.hterm.termios.cc[i] = view.getUint8(termios.C_CC_OFFSET + i);
        }

        // TODO: flush pending input for TCSETSF

        this.hterm.terminal.setInsertMode(
          (this.hterm.termios.lFlag & termios.ICANON) !== 0
        );

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCGPGRP: {
        if (buf.byteLength < 4) break;

        const pgid =
          this.hterm.foregroundGroup?.pgid ??
          this.processManager.processInfos[this.hterm.foregroundPid]?.pgid;
        if (pgid === undefined) {
          err = constants.WASI_ENOTTY;
          break;
        }

        new DataView(buf.buffer, buf.byteOffset, 4).setInt32(0, pgid, true);

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCSPGRP: {
        if (buf.byteLength < 4) break;

        if (workerId === undefined) {
          err = constants.WASI_EINVAL;
          break;
        }

        const pgid = new DataView(buf.buffer, buf.byteOffset, 4).getInt32(0, true);
        this.hterm.foregroundGroup = { pgid, owner: workerId };

        err = constants.WASI_ESUCCESS;
        break;
      }
      case ioctlRequests.TIOCGWINSZ: {
        if (buf.byteLength < 8) break;

        const winsize = await this.hterm.getScreenSize();
        const __buf = new Uint16Array(buf.buffer, buf.byteOffset);

        __buf[0] = winsize.cellsHeight;
        __buf[1] = winsize.cellsWidth;
        __buf[2] = winsize.pxWidth;
        __buf[3] = winsize.pxHeight;

        err = constants.WASI_ESUCCESS;
        break;
      }
      default: {
        if (
          (ioctlRequests.TCGETS <= request && request <= ioctlRequests.FIOQSIZE) ||
          (ioctlRequests.TIOCGPTN <= request && request <= ioctlRequests.TIOCGEXCL) ||
          (ioctlRequests.FIOSETOWN <= request && request <= ioctlRequests.SIOCGSTAMPNS)
        ) {
          err = constants.WASI_ENOTSUP;
        } else {
          err = constants.WASI_EINVAL;
        }
        break;
      }
    }
    return err;
  }

  override addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    switch (eventType) {
      case constants.WASI_EVENTTYPE_FD_WRITE: {
        return Promise.resolve({
          userdata,
          error: constants.WASI_ESUCCESS,
          eventType,
          nbytes: 0n,
        });
      }
      case constants.WASI_EVENTTYPE_FD_READ: {
        if (this.hterm.dataForUser() === 0) {
          return new Promise((resolve: (event: PollEvent) => void) => {
            this.hterm.subs.push({
              pid: workerId,
              userdata,
              tag: eventType,
              resolve,
            });
          });
        }
        return Promise.resolve({
          userdata,
          error: constants.WASI_ESUCCESS,
          eventType,
          nbytes: BigInt(this.hterm.dataForUser()),
        });
      }
      default: {
        return Promise.resolve({
          userdata,
          error: constants.WASI_EINVAL,
          eventType,
          nbytes: 0n,
        });
      }
    }
  }
}
