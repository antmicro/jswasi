import * as constants from "./constants.js";
import ProcessManager, { DescriptorEntry } from "./process-manager.js";
import { FdTable, DEFAULT_ENV, DEFAULT_WORK_DIR } from "./process-manager.js";
import { Descriptor } from "./filesystem/filesystem.js";
import { TopLevelFs } from "./filesystem/top-level-fs.js";
import { createDeviceFilesystem, DeviceFilesystem } from "./filesystem/virtual-filesystem/devices/device-filesystem.js";
import { ProcFilesystem } from "./filesystem/proc-filesystem/proc-filesystem.js";
import {
  DriverManager,
  major,
} from "./filesystem/virtual-filesystem/devices/driver-manager.js";
import { getBootMessages, logLevel } from "./kernel-log.js";
import { formatKernelLog } from "./utils.js";
// @ts-ignore
import untar from "./third_party/js-untar.js";
import { HtermDeviceDriver } from "./filesystem/virtual-filesystem/terminals/hterm-terminal.js";
import { TerminalDescriptor } from "./filesystem/virtual-filesystem/terminals/terminal-descriptor.js";
import { CONSOLE_NUMBER } from "./filesystem/virtual-filesystem/terminals/console.js";
import { InputDeviceDriver } from "./filesystem/virtual-filesystem/devices/input.js";
import { JsInterface, ProcessStream, StdioFifos, createStdioFifos } from "./js-interface.js";

declare global {
  interface Window {
    logOutput: boolean;
    stdoutAttached: boolean;
    buffer: string;
  }
}

const LOAD_AVERAGE_INTERVAL = 5000;

const DEVICE_NAMES: Record<number, string> = {
  1: "terminal",
  6: "framebuffer",
  7: "keyboard and mouse",
};

export class Jswasi {
  private processManager: ProcessManager;
  private topLevelFs: TopLevelFs;
  private driverManager: DriverManager;
  private deviceFilesystem: DeviceFilesystem;
  private devFsPromise: Promise<void>;
  public jsInterface: JsInterface;

  // The function that prints text on the first terminal, or on the console if
  // the init system uses it
  private getPrint(): ((text: string) => void) | undefined {
    const driver = this.driverManager.getDriver(major.MAJ_HTERM) as HtermDeviceDriver;
    const terminal = driver.terminals[0]?.terminal;
    if (terminal) return (text) => terminal.io.print(text);

    const input = this.driverManager.getDriver(major.MAJ_INPUT) as InputDeviceDriver;
    const console = input.terminals[CONSOLE_NUMBER];
    return this.usesConsole && console
      ? (text) => console.sendTerminalOutput(text)
      : undefined;
  }

  private usesConsole: boolean = false;

  // Undefined until the kernel config is known, messages wait for it
  private quiet: boolean | undefined = undefined;
  private waitingMessages: { msg: string; line: string }[] = [];

  private setQuiet(quiet: boolean) {
    this.quiet = quiet;
    for (const { msg, line } of this.waitingMessages.splice(0))
      this.__printk(msg, line);
  }

  // Print a message that is not an error
  private __printk(msg: string, line?: string) {
    if (line === undefined) {
      line = msg && formatKernelLog(msg);
      if (msg) this.processManager.log.add(line);
    }
    if (this.quiet === undefined) this.waitingMessages.push({ msg, line });
    else if (this.quiet) console.debug(msg);
    else this.__printLine(msg, line);
  }

  private __printError(msg: string) {
    const line = formatKernelLog(msg);
    this.processManager.log.add(line, logLevel.ERROR);
    this.__printLine(msg, line);
  }

  private __printLine(msg: string, line: string) {
    const print = this.getPrint();
    if (print) print(`${line}\r\n`);
    else console.log(msg);
  }

  constructor() {
    this.driverManager = new DriverManager();
    this.topLevelFs = new TopLevelFs();
    this.processManager = new ProcessManager("process.js", this.topLevelFs, this.driverManager);
    const { processManager } = this;
    for (const message of getBootMessages(processManager.getMemory(), processManager.getCpus()))
      this.__printk(message);
    this.devFsPromise = createDeviceFilesystem(this.driverManager, this.processManager).then(devfs => {
      this.deviceFilesystem = devfs;
    });
    this.jsInterface = new JsInterface();
  }

  public async attachDevice(device: Object, major: major): Promise<number> {
    await this.devFsPromise;
    this.processManager.log.add(
      formatKernelLog(`Attaching ${DEVICE_NAMES[major] ?? "device"}`)
    );
    return this.driverManager.attachDevice(device, major);
  }

  public async tearDown(println: (msg: string) => void) {
    println("Starting purge...");
    const handle = await navigator.storage.getDirectory();

    println("Cleaning storage...");
    // Caused by invalid types, can be fixed by using @types/wicg-file-system-access
    // @ts-ignore
    for await (const name of handle.keys()) {
      println(`Removing ${name}...`);
      await handle.removeEntry(name, { recursive: true });
    }

    println("Cleaning metadata...");
    await new Promise<void>((resolve, reject) => {
      const req = window.indexedDB.deleteDatabase("keyval-store");
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    println("Purge complete");
  }

  // If `pipeStdio` is set, stdin, stdout and stderr of the init process are
  // connected to fifos and their other ends are returned. Nothing is returned
  // if init was not started, e.g. when the page is about to be reloaded.
  public async init(config?: KernelConfig, useServiceWorker?: boolean, pipeStdio?: false): Promise<void>;
  public async init(
    config: KernelConfig | undefined,
    useServiceWorker: boolean | undefined,
    pipeStdio: true
  ): Promise<ProcessStream | undefined>;
  public async init(
    config?: KernelConfig,
    useServiceWorker: boolean = true,
    pipeStdio: boolean = false
  ): Promise<ProcessStream | undefined | void> {
    try {
      return await this.start(config, useServiceWorker, pipeStdio);
    } catch (e) {
      this.__printError(`Could not start the kernel: ${e}`);
      throw e;
    }
  }

  private async start(
    config: KernelConfig | undefined,
    useServiceWorker: boolean,
    pipeStdio: boolean
  ): Promise<ProcessStream | undefined | void> {
    await this.devFsPromise;
    const readConfig = ({ console, quiet = false }: KernelConfig) => {
      this.usesConsole = !pipeStdio && /^\/dev\/tty[01]$/.test(console);
      this.setQuiet(quiet);
    };
    if (config !== undefined) readConfig(config);

    if (!navigator.storage.getDirectory) {
      this.__printError(
        "Your browser doesn't support File System Access API yet."
      );
      this.__printError("We recommend using Chrome for the time being.");
      return;
    }

    if (useServiceWorker) {
      this.__printk('Registering service worker');
      if (!(await initServiceWorker())) {
        this.__printError("Service Worker registration failed");
        return;
      }
    }

    // If SharedArrayBuffer is undefined then most likely, the service
    // worker has not yet reloaded the page. In such case, stop further
    // execution so that it is not abruptly interrupted by the page being
    // reloaded.
    if (typeof SharedArrayBuffer === 'undefined') {
      if (useServiceWorker) {
        this.__printk("SharedArrayBuffer undefined, reloading page");
        // On chromium, window.location.reload sometimes does not work.
        window.location.href = window.location.href;
      } else {
        this.__printError("SharedArrayBuffer undefined, aborting");
      }
      return;
    }

    if (config == undefined) {
      this.__printk('Reading kernel config');
      config = await getKernelConfig(this.topLevelFs);
      readConfig(config);
    }

    if (
      (await mountRootfs(this.topLevelFs, config.mountConfig)) !==
      constants.WASI_ESUCCESS
    ) {
      this.__printError("Failed to mount root filesystem");
    }

    // If the init system is present in the filesystem, assume that the rootfs
    // is already initialized
    this.__printk("Reading init system");
    const { err: openErr, desc: initDesc } = await this.topLevelFs.open(
      config.init,
      constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
    );
    // The file can be missing even if its metadata exists
    const err = openErr || (await initDesc.getFilestat()).err;

    if (err !== constants.WASI_ESUCCESS) {
      this.__printk('Init system not present');
      this.__printk('Starting rootfs initialization');
      // Use the default rootfs if it is not defined in the kernel config
      let __rootfs = config.rootfs;
      if (__rootfs === undefined) {
        this.__printk('Rootfs image not configured in kernel config, using default');
        __rootfs = "https://antmicro.github.io/jswasi-rootfs/rootfs.tar.gz";
      }

      const rootfsTarResponse = await fetch(__rootfs);
      if (!rootfsTarResponse.ok)
        throw new Error(
          `Could not download ${__rootfs}: status ${rootfsTarResponse.status}`
        );
      const contentEncoding = rootfsTarResponse.headers.get("Content-Encoding");
      const contentType = rootfsTarResponse.headers.get("Content-Type");
      let tarStream = rootfsTarResponse.body;

      if (contentEncoding === "gzip" || contentType.includes("gzip")) {
        tarStream = gunzip(tarStream);
      }

      let errMsg = '';
      if (err === constants.WASI_ENOTRECOVERABLE) {
        this.__printError('Root filesystem corrupted, attempting recovery mode');
        this.topLevelFs.removeMount("/");

        // If there is an error, nothing can be done
        await mountRootfs(this.topLevelFs, RECOVERY_MOUNT_CONFIG);
        this.__printk('VirtualFilesystem mounted on /');

        errMsg = 'Could not initialize rootfs in recovery mode. Trying to purge.';
      }

      const tarBuffer = await new Response(tarStream).arrayBuffer();
      const initErr = await this.initFs(this.topLevelFs, tarBuffer);

      if (initErr !== constants.WASI_ESUCCESS) {
        errMsg = errMsg || 'Could not initialize rootfs. Trying to purge.';
        this.__printError(errMsg);
        await this.tearDown((msg: string) => this.__printError(msg));
        return;
      }

      if (err === constants.WASI_ENOTRECOVERABLE) {
        await recoveryMotd(this.topLevelFs);
      }

      this.__printk('Rootfs initialized');
    }

    await this.topLevelFs.createDir("/dev");
    this.__printk('Mounting device filesystem');
    await this.topLevelFs.addMountFs(
      "/dev",
      this.deviceFilesystem
    );

    await this.topLevelFs.createDir("/proc");
    this.__printk('Mounting proc filesystem');
    await this.topLevelFs.addMountFs("/proc", new ProcFilesystem(this.processManager));
    setInterval(
      () => this.processManager.updateLoadAverage(LOAD_AVERAGE_INTERVAL),
      LOAD_AVERAGE_INTERVAL
    );

    await this.topLevelFs.createDir("/tmp");
    this.__printk('Mounting temp filesystem');
    await this.topLevelFs.addMount(undefined, "", undefined, "/tmp", "vfs", 0n, {});

    let res = await this.topLevelFs.open("/");
    if (res.err) {
      this.__printError("Could not open root file descriptor for the init system");
      return;
    }

    // This is a hacky way of adding a foreground to a process
    const __res = await this.topLevelFs.open("/dev/ttyH0");
    let tty = __res.err === constants.WASI_ESUCCESS ?
      { maj: major.MAJ_HTERM, min: 0 } : null;

    const fds: Record<number, DescriptorEntry> = {
      3: new DescriptorEntry(res.desc),
    };

    let stdio: StdioFifos | undefined;
    if (pipeStdio) {
      const result = await createStdioFifos(this.topLevelFs, "/dev/init");
      if (!result.ok) {
        this.__printError("Could not create stdio of the init system");
        return;
      }
      stdio = result.value;
      stdio.process.forEach((desc, fd) => {
        fds[fd] = new DescriptorEntry(desc);
      });
    }

    if (config.console !== undefined && !pipeStdio) {
      const { err, desc } = await this.topLevelFs.open(
        config.console,
        constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
        0,
        0,
        constants.WASI_EXT_RIGHTS_STDIN | constants.WASI_EXT_RIGHTS_STDOUT
      );
      if (err === constants.WASI_ESUCCESS) {
        for (const fd of [0, 1, 2]) fds[fd] = new DescriptorEntry(desc);
        if (desc instanceof TerminalDescriptor) tty = desc.terminal.tty;
      } else {
        this.__printError(`Could not open the console ${config.console}`);
      }
    }

    if (config.initPid !== undefined)
      this.processManager.setInitPid(config.initPid);

    this.__printk('Starting init');
    const pid = await this.processManager.spawnProcess(
      null, // parent_id
      null, // parent_lock
      config.init,
      new FdTable(fds),
      config.initArgs,
      DEFAULT_ENV,
      false,
      DEFAULT_WORK_DIR,
      tty,
      true
    );
    // An error code is returned if the program can not be loaded
    if (pid !== this.processManager.initPid) {
      this.__printError(`Could not start ${config.init}: error ${pid}`);
      return;
    }

    if (stdio)
      return { ...stdio.kernel, pid: this.processManager.initPid };
  }

  // setup filesystem
  private async initFs(fs: TopLevelFs, tar: ArrayBuffer) : Promise<number> {
    const print = this.quiet ? undefined : this.getPrint();

    this.__printk("Extracting rootfs");
    const untared = await untar(tar);
    this.__printk("Extracted rootfs, writing to filesystem");

    let lastProgress = 0;
    function printProgress(i: number, isLast: boolean = false) {
      const now = performance.now();
      if (!print || (!isLast && now - lastProgress < PROGRESS_INTERVAL)) return;
      lastProgress = now;
      print(
        `\r\x1b[2K${formatKernelLog("")}Written ${i} of ${untared.length} files...`
      );
    }

    // Dates in the archive are in seconds, and can be missing
    const setTime = async (desc: Descriptor, mtime: number): Promise<number> => {
      if (!Number.isFinite(mtime)) return constants.WASI_ESUCCESS;
      const time = BigInt(Math.floor(mtime)) * 1_000_000_000n;
      return desc.setFilestatTimes(time, time);
    };
    const writeFile = async (name: string, blob: Blob, mtime: number): Promise<number> => {
      const { err, desc } = await fs.open(name, 0, constants.WASI_O_CREAT);
      if (err !== constants.WASI_ESUCCESS) return err;
      const { err: writeErr } = await desc.write(await blob.arrayBuffer());
      return writeErr || (await setTime(desc, mtime)) || (await desc.close());
    };

    // Files do not depend on each other, only on directories and links
    const writes = new Map<string, Promise<number>>();
    const finishWrites = async () => {
      const results = await Promise.all(writes.values());
      writes.clear();
      return results.find((err) => err !== constants.WASI_ESUCCESS) ?? constants.WASI_ESUCCESS;
    };

    for (let i = 0; i < untared.length; i++) {
      printProgress(i);
      const entry = untared[i];
      let err = constants.WASI_ESUCCESS;
      switch (entry.type) {
        case "":
        case TAR_FILETYPE.FILE:
          if (writes.size >= MAX_PARALLEL_WRITES || writes.has(entry.name))
            err = await finishWrites();
          writes.set(entry.name, writeFile(entry.name, entry.blob, entry.mtime));
          break;
        case TAR_FILETYPE.DIRECTORY:
          err = await fs.createDir(entry.name);
          // For example "./", the root directory
          if (err === constants.WASI_EEXIST) err = constants.WASI_ESUCCESS;
          break;
        case TAR_FILETYPE.SYMLINK:
          err = await fs.addSymlink(entry.linkname, entry.name);
          break;
      }
      if (err !== constants.WASI_ESUCCESS) return err;
    }
    const err = await finishWrites();
    if (err !== constants.WASI_ESUCCESS) return err;

    // New files change the date of a directory
    for (const { type, name, mtime } of untared) {
      if (type !== TAR_FILETYPE.DIRECTORY) continue;
      const { err, desc } = await fs.open(name);
      if (err === constants.WASI_ESUCCESS) await setTime(desc, mtime);
    }
    printProgress(untared.length, true);
    if (print) print("\r\n");
    return constants.WASI_ESUCCESS;
  }
}

// In milliseconds
const PROGRESS_INTERVAL = 50;
const MAX_PARALLEL_WRITES = 32;

const INIT_FSA_ID = "fsa0";
const BOOT_KERNEL_CONFIG_PATH = "/config.json";

const RECOVERY_MOUNT_CONFIG: MountConfig = {
  fsType: "vfs",
  opts: {},
};

async function recoveryMotd(tfs: TopLevelFs) {
  const { err, desc } = await tfs.open(
    "/etc/motd",
    constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
    constants.WASI_O_CREAT | constants.WASI_O_TRUNC
  );
  if (err !== constants.WASI_ESUCCESS) return;

  const arr = new TextEncoder().encode(
    "\n[WARNING] Could not mount filesystem, volatile filesystem used as root for recovery\n"
  );
  await desc.write(arr.buffer as ArrayBuffer);

  await desc.close();
}

async function fetchFile(
  fs: TopLevelFs,
  filename: string,
  address: string,
  refetch: boolean = true
): Promise<number> {
  const { err, desc } = await fs.open(
    filename,
    constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
    constants.WASI_O_CREAT
  );
  if (err !== constants.WASI_ESUCCESS) {
    console.warn(`Unable to resolve path for ${filename}`);
    return err;
  }

  // only fetch binary if not yet present
  if (refetch || (await desc.getFilestat()).filestat.size === 0n) {
    await desc.truncate(0n);
    const response = await fetch(address);
    if (response.status != 200) {
      return constants.WASI_ENOENT;
    } else {
      const { err, stream } = await desc.writableStream();
      if (err != constants.WASI_ESUCCESS) {
        return err;
      }
      await response.body?.pipeTo(stream);
    }
  }

  await desc.close();
  return constants.WASI_ESUCCESS;
}

const enum TAR_FILETYPE {
  FILE = "0",
  LINK = "1",
  SYMLINK = "2",
  CHRDEV = "3",
  BLKDEV = "4",
  DIRECTORY = "5",
  FIFO = "6",
}

function gunzip(tarStream: ReadableStream): ReadableStream {
  // @ts-ignore
  const stream = new DecompressionStream("gzip");
  return tarStream.pipeThrough(stream);
}

function initServiceWorker(): Promise<boolean> {
  return new Promise(resolve => {
    navigator.serviceWorker.register("service-worker.js").then(
      registration => {
        if (registration !== undefined) {
          registration.onupdatefound = () => resolve(true);

          if (registration.active)
            resolve(true);
        };
      },
      _ => resolve(false),
    );
  });
}

type KernelConfig = {
  init: string;
  initArgs: string[];
  // PID of the init system, 0 by default
  initPid?: number;
  // Device used as stdin, stdout and stderr of the init system. By default
  // it has to open them on its own.
  console?: string;
  // Print only errors, other messages of the kernel go to the browser console
  quiet?: boolean;
  rootfs: string;
  mountConfig: MountConfig;
};

type MountConfig = {
  fsType: string;
  opts: any;
};

async function getKernelConfig(tfs: TopLevelFs): Promise<KernelConfig> {
  await tfs.addMount(undefined, "", undefined, "/", "fsa", 0n, {
    name: INIT_FSA_ID,
    create: "true",
    keepMetadata: "false",
  });

  let kernelConfig: KernelConfig;

  const { err, desc } = await tfs.open(BOOT_KERNEL_CONFIG_PATH);
  if (err === constants.WASI_ESUCCESS) {
    let { err, content } = await desc.read_str();
    if (err === constants.WASI_ESUCCESS) {
      try {
        kernelConfig = JSON.parse(content);
      } catch (_) { }
    }
    await desc.close();
  } else {
    await fetchFile(tfs, BOOT_KERNEL_CONFIG_PATH, "resources/config.json");

    const { desc } = await tfs.open(BOOT_KERNEL_CONFIG_PATH);
    const { content } = await desc.read_str();
    kernelConfig = JSON.parse(content);
  }
  tfs.removeMount("/");

  return kernelConfig;
}

function mountRootfs(
  tfs: TopLevelFs,
  mountConfig: MountConfig
): Promise<number> {
  return tfs.addMount(
    undefined,
    "",
    undefined,
    "/",
    mountConfig.fsType,
    0n,
    mountConfig.opts
  );
}
