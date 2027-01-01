// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";
// import * as termios from "./termios.js";
import { major } from "../devices/driver-manager.js";
import {
  TerminalDriver,
  AbstractTermiosTerminal,
  Winsize,
} from "./terminal.js";
import { TerminalDescriptor } from "./terminal-descriptor.js";
import * as termios from "./termios.js";
import {
  DEFAULT_ENV,
  DEFAULT_WORK_DIR,
  DescriptorEntry,
  FdTable,
} from "../../../process-manager.js";
import { Fdflags, Rights, Descriptor } from "../../filesystem.js";
import * as constants from "../../../constants.js";
import { initFilesystem } from "../../top-level-fs.js";
import ProcessManager from "../../../process-manager.js";

export const DEFAULT_HTERM_TERMIOS: termios.Termios = {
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

  override termiosChanged(): void {
    this.terminal.setInsertMode((this.termios.lFlag & termios.ICANON) !== 0);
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
    __term.tty = { maj: major.MAJ_HTERM, min: __ttyMin };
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

class VirtualHtermDescriptor extends TerminalDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    private hterm: Hterm,
    processManager: ProcessManager
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino, hterm, processManager);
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
}
