import { VERSION_BANNER } from "../../src/kernel-log";
import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import ProcessManager, { DescriptorEntry, FdTable } from "../../src/process-manager";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { ProcFilesystem } from "../../src/filesystem/proc-filesystem/proc-filesystem";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import syscallCallback from "../../src/syscalls";
import * as constants from "../../src/constants";

// Programs for Linux have to understand these files
describe("Test format of proc files", () => {
  const EMPTY_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
  const INIT = 0;
  const globals = globalThis as any;

  let manager: ProcessManager;
  let tfs: TopLevelFs;
  let pid: number;

  const spawn = (parent: number | null, args: string[], lock: Int32Array | null = null) =>
    manager.spawnProcess(
      parent, lock, "/program", new FdTable({}), args, {}, lock === null, "/"
    );

  async function read(path: string, reader = INIT): Promise<string> {
    const { err, desc } = await tfs.open(
      path, constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW, 0, 0,
      constants.WASI_RIGHTS_ALL, constants.WASI_RIGHTS_ALL, reader
    );
    expect(err).toBe(constants.WASI_ESUCCESS);
    return (await desc.read_str()).content;
  }

  // Fields of proc_pid_stat(5), the first one has index 1
  async function stat(id: number, reader = INIT): Promise<string[]> {
    const content = await read(`/proc/${id}/stat`, reader);
    const [, head, comm, rest] = content.match(/^(\d+) \((.*)\) (.*)\n$/);
    return ["", head, comm, ...rest.split(" ")];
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
    const { desc } = await tfs.open("/program", 0, constants.WASI_O_CREAT);
    await desc.write(EMPTY_MODULE.buffer as ArrayBuffer);

    manager = new ProcessManager("process.js", tfs, new DriverManager());
    await tfs.createDir("/proc");
    await tfs.addMountFs("/proc", new ProcFilesystem(manager));
    await spawn(null, ["init"]);
    pid = await spawn(INIT, ["program", "a b", ""]);
  });

  afterEach(() => {
    delete globals.Worker;
    delete globals.window;
  });

  test("Stat of a process should have all fields", async () => {
    manager.setProcessGroup(INIT, pid, 0);
    const info = manager.processInfos[pid];
    info.signalState[constants.PROCESS_STATE_MEMORY] = 5;

    const fields = await stat(pid);
    expect(fields.length - 1).toBe(52);
    expect(fields.slice(3).every((field) => /^(-?\d+|[RST])$/.test(field))).toBe(true);
    expect(fields[1]).toBe(String(pid));
    expect(fields[2]).toBe("program");
    expect(fields[4]).toBe(String(INIT));
    expect(fields[5]).toBe(String(pid));
    expect(fields[20]).toBe("1");
    expect(fields[23]).toBe(String(5 * 65536));
    expect(fields[24]).toBe("5");
    expect((await read(`/proc/${pid}/statm`)).split(" ").slice(0, 2)).toEqual(["5", "5"]);
    expect((await stat(INIT))[4]).toBe("0");

    // in clock ticks since boot
    const age = performance.now() - Number(fields[22]);
    expect(age).toBeGreaterThanOrEqual(-2);
    expect(age).toBeLessThan(1000);
  });

  test("Process should have its own CPU time", async () => {
    const info = manager.processInfos[pid];
    info.enterSyscall();
    info.cpuTime = 1234;
    expect((await stat(pid)).slice(14, 18)).toEqual(["1234", "0", "0", "0"]);
    info.leaveSyscall();
    info.runningSince -= 500;
    expect(Number((await stat(pid))[14])).toBeGreaterThanOrEqual(1734);
  });

  test("State should be visible", async () => {
    const info = manager.processInfos[pid];
    expect((await stat(pid))[3]).toBe("R");
    info.enterSyscall();
    expect((await stat(pid))[3]).toBe("S");
    expect((await stat(pid, pid))[3]).toBe("R"); // it reads its own file
    manager.sendSignal(pid, constants.WASI_SIGSTOP);
    expect((await stat(pid))[3]).toBe("T");
    expect(await read(`/proc/${pid}/status`)).toContain("State:\tT (stopped)\n");
  });

  test("Status should show signals", async () => {
    const info = manager.processInfos[pid];
    info.ignoredSignals = 1 << constants.WASI_SIGHUP;
    info.caughtSignals = 1 << constants.WASI_SIGTERM;
    const status = await read(`/proc/${pid}/status`);
    expect(status).toContain("SigIgn:\t0000000000000001\n");
    expect(status).toContain("SigCgt:\t0000000000004000\n");
  });

  test("Program that replaced a process should have its parent", async () => {
    const program = await spawn(pid, ["program"], new Int32Array(new SharedArrayBuffer(4)));
    expect((await stat(program))[4]).toBe(String(pid));
    manager.processInfos[pid].execChild = program;
    expect((await stat(program))[4]).toBe(String(INIT));
  });

  test("Symlink to a directory should be openable as a directory", async () => {
    const { err, desc } = await tfs.open(
      "/proc/self", constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
      constants.WASI_O_DIRECTORY, 0, constants.WASI_RIGHTS_ALL,
      constants.WASI_RIGHTS_ALL, pid
    );
    expect(err).toBe(constants.WASI_ESUCCESS);
    expect((await desc.readdir(true)).dirents.map(({ name }) => name)).toContain("stat");
  });

  test("Open files should be listed and openable", async () => {
    const open = async (path: string) => {
      const { err, desc } = await tfs.open(
        path, constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW, 0, 0,
        constants.WASI_RIGHTS_ALL, constants.WASI_RIGHTS_ALL, pid
      );
      expect(err).toBe(constants.WASI_ESUCCESS);
      return desc;
    };
    const file = await open("/program");
    const fd = manager.processInfos[pid].fds.addFile(file);

    const { dirents } = await (await open("/proc/self/fd")).readdir(true);
    expect(dirents.map(({ name }) => name)).toEqual([String(fd)]);
    expect((await tfs.readLink(undefined, `/proc/${pid}/fd/${fd}`)).path).toBe("/program");

    await file.seek(4n, constants.WASI_WHENCE_SET);
    const again = await open(`/proc/self/fd/${fd}`);
    expect(new Uint8Array((await again.read(4)).buffer)).toEqual(EMPTY_MODULE.slice(0, 4));

    for (const name of ["77", "x", "0x0", "-1"])
      expect((await tfs.open(`/proc/${pid}/fd/${name}`)).err).toBe(constants.WASI_ENOENT);
  });

  test("Open files should be available in /dev", async () => {
    await tfs.createDir("/dev");
    await tfs.addMountFs("/dev", await createDeviceFilesystem(new DriverManager(), undefined));
    const open = (path: string, rights: bigint) =>
      tfs.open(path, constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW, 0, 0, rights, rights, pid);
    const { fds } = manager.processInfos[pid];
    fds.setFd(0, new DescriptorEntry((await open("/program", constants.WASI_RIGHTS_ALL)).desc));

    const stdin = await open("/dev/stdin", constants.WASI_EXT_RIGHTS_STDIN);
    expect(stdin.err).toBe(constants.WASI_ESUCCESS);
    expect(stdin.desc.getPath()).toBe("/program");
    expect((await open("/dev/fd/9", constants.WASI_EXT_RIGHTS_STDIN)).err).toBe(constants.WASI_ENOENT);

    await tfs.mknodat(undefined, "/dev/pipe", -1, -1);
    const writer = (await open("/dev/pipe", constants.WASI_EXT_RIGHTS_STDOUT)).desc;
    fds.setFd(9, new DescriptorEntry((await open("/dev/pipe", constants.WASI_EXT_RIGHTS_STDIN)).desc));
    const reader = await open("/dev/fd/9", constants.WASI_EXT_RIGHTS_STDIN);
    expect(reader.err).toBe(constants.WASI_ESUCCESS);
    await writer.write(new TextEncoder().encode("abc").buffer as ArrayBuffer);
    expect(new TextDecoder().decode((await reader.desc.read(10)).buffer)).toBe("abc");
  });

  test("Symlinks inside of a path should always be followed", async () => {
    const open = (path: string) =>
      tfs.open(path, 0, 0, 0, constants.WASI_RIGHTS_ALL, constants.WASI_RIGHTS_ALL, pid);
    const comm = await open("/proc/self/comm");
    expect(comm.err).toBe(constants.WASI_ESUCCESS);
    expect((await comm.desc.read_str()).content).toBe("program\n");
    expect((await tfs.readLink(undefined, "/proc/self/exe", pid)).path).toBe("/program");
    expect((await tfs.readLink(undefined, "/proc/self", pid)).path).toBe(String(pid));
    expect((await open("/proc/self/comm/x")).err).toBe(constants.WASI_ENOTDIR);
    expect((await open("/program/x")).err).toBe(constants.WASI_ENOTDIR);
  });

  test("Arguments and name should be available", async () => {
    expect(await read(`/proc/${pid}/cmdline`)).toBe("program\0a b\0\0");
    expect(await read(`/proc/${pid}/comm`)).toBe("program\n");
    expect((await tfs.readLink(undefined, `/proc/${pid}/exe`)).path).toBe("/program");
  });

  test("Mounts should have the format of fstab", async () => {
    await tfs.createDir("/a b");
    await tfs.addMountFs("/a b", new VirtualFilesystem());
    const mounts = "vfs / vfs rw 0 0\nproc /proc proc rw 0 0\nvfs /a\\040b vfs rw 0 0\n";
    expect(await read("/proc/mounts")).toBe(mounts);
    expect(await read("/proc/self/mounts")).toBe(mounts);
    expect(await read("/proc/filesystems")).toContain("nodev\tvfs\n");
  });

  test("Meminfo should count the memory of processes if the browser does not", async () => {
    const values = async () => (await read("/proc/meminfo")).match(/\d+/g).map(Number);
    const total = 4 * 1024 * 1024;
    const { desc } = await tfs.open("/data", 0, constants.WASI_O_CREAT);
    await desc.write(new ArrayBuffer(64 * 1024 - EMPTY_MODULE.byteLength));
    manager.processInfos[INIT].signalState[constants.PROCESS_STATE_MEMORY] = 2;
    manager.processInfos[pid].signalState[constants.PROCESS_STATE_MEMORY] = 5;
    expect(await values()).toEqual([total, total - 8 * 64, total - 8 * 64]);

    // The program was replaced by exec
    manager.processInfos[pid].execChild = 9;
    expect(await values()).toEqual([total, total - 3 * 64, total - 3 * 64]);

    (performance as any).memory = { jsHeapSizeLimit: 4096, usedJSHeapSize: 1024 };
    expect(await values()).toEqual([4, 3, 3]);
    delete (performance as any).memory;
  });

  test("Memory of deleted files should be released", async () => {
    const { used } = manager.getMemory();
    const { desc } = await tfs.open("/data", 0, constants.WASI_O_CREAT);
    await desc.write(new ArrayBuffer(1000));
    await tfs.open("/data");
    expect(manager.getMemory().used).toBe(used + 1000);

    expect(await tfs.removeEntry("/data", false)).toBe(constants.WASI_ESUCCESS);
    expect(manager.getMemory().used).toBe(used);
    // Programs can use an open file after it is deleted
    await desc.pwrite(Uint8Array.of(7).buffer, 1000n);
    expect((await desc.pread(9, 999n)).buffer).toEqual(Uint8Array.of(0, 7).buffer);
  });

  test("Files should not be moved to another filesystem", async () => {
    await tfs.createDir("/tmp");
    await tfs.addMount(undefined, "", undefined, "/tmp", "vfs", 0n, {});
    await tfs.open("/tmp/file", 0, constants.WASI_O_CREAT);
    expect(await tfs.move(undefined, "/tmp/file", undefined, "/file")).toBe(constants.WASI_EXDEV);
    expect((await tfs.open("/file")).err).toBe(constants.WASI_ENOENT);
    expect(await tfs.move(undefined, "/tmp/file", undefined, "/tmp/other")).toBe(constants.WASI_ESUCCESS);
  });

  test("Size of a filesystem should be available", async () => {
    const statfs = async (path: string) => {
      const sharedBuffer = new SharedArrayBuffer(24);
      await syscallCallback(
        { data: [pid, "statfs", { sharedBuffer, path }] } as MessageEvent, manager
      );
      return [
        new Int32Array(sharedBuffer, 0, 1)[0],
        ...Array.from(new BigUint64Array(sharedBuffer, 8, 2), Number),
      ];
    };

    (performance as any).memory = { jsHeapSizeLimit: 1000, usedJSHeapSize: 400 };
    expect(await statfs("/program")).toEqual(
      [constants.WASI_ESUCCESS, 600 + EMPTY_MODULE.byteLength, 600]
    );
    delete (performance as any).memory;
    expect(await statfs("/")).toEqual(
      [constants.WASI_ESUCCESS, 2 ** 32, 2 ** 32 - EMPTY_MODULE.byteLength]
    );
    expect(await statfs("/proc")).toEqual([constants.WASI_ESUCCESS, 0, 0]);
    expect((await statfs("/missing"))[0]).toBe(constants.WASI_ENOENT);
  });

  test("Only mount points inside of a filesystem should keep it busy", async () => {
    await tfs.createDir("/p");
    await tfs.addMountFs("/p", new VirtualFilesystem());
    await tfs.createDir("/p/inner");
    await tfs.addMountFs("/p/inner", new VirtualFilesystem());
    expect(tfs.removeMount("/p")).toBe(constants.WASI_EBUSY);
    expect(tfs.removeMount("/p/inner")).toBe(constants.WASI_ESUCCESS);
    expect(tfs.removeMount("/p")).toBe(constants.WASI_ESUCCESS); // not /proc
    expect(tfs.removeMount("/")).toBe(constants.WASI_EBUSY);
  });

  test("CPU time of all processes should be reported", async () => {
    manager.processInfos[pid].enterSyscall();
    manager.processInfos[INIT].enterSyscall();
    manager.processInfos[pid].cpuTime = 1000;
    manager.processInfos[INIT].cpuTime = 0;
    manager.terminatedCpuTime = 500;
    const [cpu, ...rest] = (await read("/proc/stat")).split("\n");
    expect(cpu).toMatch(/^cpu  1500 0 0 \d+ 0 0 0 0 0 0$/);
    expect(rest).toContain("processes 2");
    expect(await read("/proc/uptime")).toMatch(/^\d+\.\d\d \d+\.\d\d\n$/);
  });

  test("The version should be the first message of the kernel", async () => {
    expect(await read("/proc/version")).toBe(`${VERSION_BANNER}\n`);
  });

  test("Processors should be listed", async () => {
    const original = Object.getOwnPropertyDescriptor(globals, "navigator");
    Object.defineProperty(globals, "navigator", {
      value: { hardwareConcurrency: 3 }, configurable: true,
    });
    const cpuinfo = await read("/proc/cpuinfo");
    expect(cpuinfo.match(/^processor\t: \d$/gm)).toEqual(
      ["processor\t: 0", "processor\t: 1", "processor\t: 2"]
    );
    const stat = await read("/proc/stat");
    expect(stat.match(/^cpu\d (\d+ ){9}\d+$/gm)).toHaveLength(3);
    if (original) Object.defineProperty(globals, "navigator", original);
    else delete globals.navigator;
  });

  test("Load average should follow the number of running processes", async () => {
    expect(await read("/proc/loadavg")).toBe("0.00 0.00 0.00 2/2 1\n");
    for (let i = 0; i < 12; i++) manager.updateLoadAverage(5000);
    const [one, five] = (await read("/proc/loadavg")).split(" ").map(Number);
    expect(one).toBeCloseTo(2 * (1 - Math.exp(-1)), 1);
    expect(five).toBeLessThan(one);
  });
});
