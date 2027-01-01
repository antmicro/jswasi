import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import { FileEvent, inotifyCall, notifyDescriptor } from "../../src/filesystem/file-events";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { FdTable } from "../../src/process-manager";
import { InotifyArgs } from "../../src/types";
import * as constants from "../../src/constants";

const { WASI_ESUCCESS, WASI_EAGAIN, WASI_EINVAL } = constants;
const CHANGES =
  FileEvent.CREATE | FileEvent.DELETE | FileEvent.MOVED_FROM | FileEvent.MOVED_TO |
  FileEvent.MODIFY | FileEvent.CLOSE_WRITE | FileEvent.DELETE_SELF | FileEvent.MOVE_SELF;

let fds: FdTable;
let tfs: TopLevelFs;
let manager: any;
let inotify: number;

const call = async (op: InotifyArgs["op"], args: Partial<InotifyArgs> = {}) =>
  await inotifyCall(manager, 0, { op, fd: inotify, sharedBuffer: undefined, ...args });
const watch = async (path: string, mask: number = CHANGES) => await call("add", { path, mask });
const open = async (path: string, flags = constants.WASI_O_CREAT) => (await tfs.open(path, 0, flags)).desc;

// [watch, mask, name, has a cookie]
async function read(size = 4096): Promise<[number, number, string, boolean][]> {
  const { err, buffer } = await fds.getDesc(inotify).read(size, 0);
  if (err !== WASI_ESUCCESS) return [];
  const events: [number, number, string, boolean][] = [];
  for (let offset = 0; offset < buffer.byteLength; ) {
    const [id, mask, cookie, length] = new Uint32Array(buffer, offset, 4);
    const name = new TextDecoder().decode(new Uint8Array(buffer, offset + 16, length));
    events.push([id, mask, name.replace(/\0+$/, ""), cookie !== 0]);
    expect(length % 16).toBe(0);
    offset += 16 + length;
  }
  return events;
}

beforeEach(async () => {
  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  fds = new FdTable({});
  manager = { filesystem: tfs, processInfos: { 0: { fds } } };
  inotify = (await call("init")).result;
  await fds.getDesc(inotify).setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
  await tfs.createDir("/dir");
});

afterEach(() => fds.tearDown());

describe("Test file events", () => {
  test("Changes in a directory should be reported", async () => {
    expect(await watch("/dir")).toEqual({ err: WASI_ESUCCESS, result: 1 });
    await tfs.createDir("/dir/a");
    await tfs.addSymlink("x", "/dir/link");
    await tfs.move(undefined, "/dir/a", undefined, "/dir/b");
    await tfs.move(undefined, "/dir/b", undefined, "/c");
    await tfs.removeEntry("/dir/link", false);
    await tfs.createDir("/other");
    expect(await read()).toEqual([
      [1, FileEvent.CREATE | FileEvent.IS_DIR, "a", false],
      [1, FileEvent.CREATE, "link", false],
      [1, FileEvent.MOVED_FROM | FileEvent.IS_DIR, "a", true],
      [1, FileEvent.MOVED_TO | FileEvent.IS_DIR, "b", true],
      [1, FileEvent.MOVED_FROM | FileEvent.IS_DIR, "b", true],
      [1, FileEvent.DELETE, "link", false],
    ]);
  });

  test("Last descriptor of a file should report that it is closed", async () => {
    await watch("/dir");
    const fd = fds.addFile(await open("/dir/file"));
    fds.duplicateFd(fd, fd + 1);
    notifyDescriptor(fds.getDesc(fd), FileEvent.MODIFY);
    // The same event comes only one time
    notifyDescriptor(fds.getDesc(fd), FileEvent.MODIFY);
    await fds.getFdEntry(fd).close();
    fds.freeFd(fd);
    expect(await read()).toEqual([[1, FileEvent.MODIFY, "file", false]]);
    await fds.getFdEntry(fd + 1).close();
    fds.freeFd(fd + 1);
    expect(await read()).toEqual([[1, FileEvent.CLOSE_WRITE, "file", false]]);
  });

  test("Watch should follow a file and end with it", async () => {
    await (await open("/dir/file")).close();
    await watch("/dir/file");
    await tfs.move(undefined, "/dir", undefined, "/moved");
    await tfs.move(undefined, "/moved/file", undefined, "/file");
    await tfs.removeEntry("/file", false);
    expect(await read()).toEqual([
      [1, FileEvent.MOVE_SELF, "", false],
      [1, FileEvent.DELETE_SELF, "", false],
      [1, FileEvent.IGNORED, "", false],
    ]);
    expect((await call("remove", { watch: 1 })).err).toBe(WASI_EINVAL);
  });

  test("Wrong requests should fail", async () => {
    expect((await watch("/none")).err).toBe(constants.WASI_ENOENT);
    expect((await watch("/dir", 0)).err).toBe(WASI_EINVAL);
    expect((await call("add", { fd: 99, path: "/", mask: 1 })).err).toBe(constants.WASI_EBADF);
    const file = fds.addFile(await open("/dir/file"));
    expect((await call("add", { fd: file, path: "/", mask: 1 })).err).toBe(WASI_EINVAL);
  });

  test("Read should wait for an event that fits", async () => {
    const desc = fds.getDesc(inotify);
    expect((await desc.read(100, 0)).err).toBe(WASI_EAGAIN);
    await desc.setFdstatFlags(0);
    await watch("/dir");

    const interrupted = desc.read(100, 5);
    desc.interrupt(5);
    expect((await interrupted).err).toBe(constants.WASI_EINTR);

    const poll = desc.addPollSub(1n, constants.WASI_EVENTTYPE_FD_READ, 0);
    const pending = desc.read(100, 1);
    await tfs.createDir("/dir/a");
    expect((await poll).nbytes).toBe(32n);
    expect((await pending).buffer.byteLength).toBe(32);

    await tfs.createDir("/dir/b");
    expect((await desc.read(31, 0)).err).toBe(WASI_EINVAL);
    expect(await read(32)).toHaveLength(1);
  });
});
