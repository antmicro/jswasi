import * as constants from "../constants.js";
import type ProcessManager from "../process-manager.js";
import type { DescriptorEntry, FdTable } from "../process-manager.js";
import { EventType, InotifyArgs, PollEvent, UserData } from "../types.js";
import { dirname, basename } from "../utils.js";
import { AbstractDeviceDescriptor, Descriptor, Filestat } from "./filesystem.js";

const { WASI_ESUCCESS, WASI_EAGAIN, WASI_EINTR, WASI_EINVAL } = constants;

// The same values as in Linux
export const enum FileEvent {
  ACCESS = 0x1,
  MODIFY = 0x2,
  ATTRIB = 0x4,
  CLOSE_WRITE = 0x8,
  CLOSE_NOWRITE = 0x10,
  OPEN = 0x20,
  MOVED_FROM = 0x40,
  MOVED_TO = 0x80,
  CREATE = 0x100,
  DELETE = 0x200,
  DELETE_SELF = 0x400,
  MOVE_SELF = 0x800,
  // Only in results
  OVERFLOW = 0x4000,
  IGNORED = 0x8000,
  IS_DIR = 0x40000000,
}
const enum WatchFlag {
  ONLY_DIR = 0x1000000,
  DONT_FOLLOW = 0x2000000,
  MASK_ADD = 0x20000000,
  ONE_SHOT = 0x80000000,
}
const ALL_EVENTS = 0xfff;
const MAX_EVENTS = 16384;
const HEADER_SIZE = 16;
const FIONREAD = 0x1b;

type Watch = { owner: InotifyDescriptor; id: number; path: string; mask: number };

const watches = new Map<string, Set<Watch>>();
let lastCookie = 0;

// Nobody has to prepare events without a watch
export const isWatched = () => watches.size !== 0;

function addWatch(watch: Watch) {
  const others = watches.get(watch.path) ?? new Set();
  watches.set(watch.path, others.add(watch));
}

function removeWatch(watch: Watch) {
  const others = watches.get(watch.path);
  others?.delete(watch);
  if (others?.size === 0) watches.delete(watch.path);
}

function send(path: string, event: number, name: string, cookie: number) {
  for (const watch of [...(watches.get(path) ?? [])]) {
    if ((watch.mask & event & ALL_EVENTS) === 0) continue;
    watch.owner.push(watch.id, event, cookie, name);
    if (watch.mask & WatchFlag.ONE_SHOT) watch.owner.remove(watch.id);
  }
}

// Tell those that watch the file or its directory
export function notify(path: string, event: number, isDirectory = false, cookie = 0) {
  if (!isWatched()) return;
  if (isDirectory) event |= FileEvent.IS_DIR;
  if (path !== "/") send(dirname(path) || "/", event, basename(path), cookie);
  // Entries of a directory come and go, the file itself does not see that
  const entryEvents =
    FileEvent.CREATE | FileEvent.DELETE | FileEvent.MOVED_FROM | FileEvent.MOVED_TO;
  if ((event & entryEvents) === 0) send(path, event, "", cookie);
}

export function notifyRemoved(path: string, isDirectory: boolean) {
  if (!isWatched()) return;
  for (const watch of [...(watches.get(path) ?? [])]) {
    if (watch.mask & FileEvent.DELETE_SELF)
      watch.owner.push(watch.id, FileEvent.DELETE_SELF, 0, "");
    watch.owner.remove(watch.id);
  }
  notify(path, FileEvent.DELETE, isDirectory);
}

export function notifyMoved(source: string, target: string, isDirectory: boolean) {
  if (!isWatched()) return;
  const cookie = ++lastCookie;
  notify(source, FileEvent.MOVED_FROM, isDirectory, cookie);
  notify(target, FileEvent.MOVED_TO, isDirectory, cookie);

  // Watches stay with the file
  for (const [path, others] of [...watches])
    if (path === source || path.startsWith(`${source}/`))
      for (const watch of [...others]) {
        removeWatch(watch);
        watch.path = target + path.slice(source.length);
        addWatch(watch);
      }
  send(target, FileEvent.MOVE_SELF, "", 0);
}

const isDirectory = (desc: Descriptor) =>
  desc.getFdstat().fs_filetype === constants.WASI_FILETYPE_DIRECTORY;

export function notifyDescriptor(desc: Descriptor, event: FileEvent) {
  if (isWatched()) {
    const path = desc.getPath();
    if (path) notify(path, event, isDirectory(desc));
  }
}

export function notifyClosed(desc: Descriptor) {
  const canWrite =
    !isDirectory(desc) &&
    (desc.getFdstat().fs_rights_base & constants.WASI_RIGHT_FD_WRITE) !== 0n;
  notifyDescriptor(desc, canWrite ? FileEvent.CLOSE_WRITE : FileEvent.CLOSE_NOWRITE);
}

type Event = { id: number; mask: number; cookie: number; name: Uint8Array };

// Size with the name, which ends with zeros and is aligned
const getSize = ({ name }: Event) =>
  HEADER_SIZE + (name.byteLength === 0 ? 0 : (name.byteLength + 16) & ~15);

export class InotifyDescriptor extends AbstractDeviceDescriptor {
  private references = 1;
  private lastId = 0;
  private watches = new Map<number, Watch>();
  private events: Event[] = [];
  private readers: { pid: number; resolve: (isInterrupted: boolean) => void }[] = [];

  constructor() {
    super(0, constants.WASI_RIGHTS_ALL, 0n);
  }

  isatty(): boolean {
    return false;
  }

  push(id: number, mask: number, cookie: number, name: string) {
    const event = { id, mask: mask >>> 0, cookie, name: new TextEncoder().encode(name) };
    const last = this.events[this.events.length - 1];
    const isSame =
      last !== undefined && last.id === id && last.mask === event.mask &&
      last.cookie === cookie && last.name.join() === event.name.join();
    if (isSame || this.events.length > MAX_EVENTS) return;
    this.events.push(
      this.events.length === MAX_EVENTS
        ? { id: -1, mask: FileEvent.OVERFLOW, cookie: 0, name: new Uint8Array(0) }
        : event
    );
    this.readers.splice(0).forEach(({ resolve }) => resolve(false));
  }

  add(path: string, mask: number): number {
    for (const watch of this.watches.values())
      if (watch.path === path) {
        watch.mask = mask & WatchFlag.MASK_ADD ? watch.mask | mask : mask;
        return watch.id;
      }
    const watch = { owner: this, id: ++this.lastId, path, mask };
    this.watches.set(watch.id, watch);
    addWatch(watch);
    return watch.id;
  }

  remove(id: number): number {
    const watch = this.watches.get(id);
    if (watch === undefined) return WASI_EINVAL;
    this.watches.delete(id);
    removeWatch(watch);
    this.push(id, FileEvent.IGNORED, 0, "");
    return WASI_ESUCCESS;
  }

  // Resolves with true if a signal interrupts it
  private async wait(pid: number): Promise<boolean> {
    if (this.events.length !== 0) return false;
    return new Promise((resolve) => this.readers.push({ pid, resolve }));
  }

  override async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    return {
      err: WASI_ESUCCESS,
      filestat: {
        dev: 0n, ino: 0n, nlink: 1n, size: 0n, atim: 0n, mtim: 0n, ctim: 0n,
        filetype: constants.WASI_FILETYPE_UNKNOWN,
      },
    };
  }

  override async read(
    len: number,
    workerId?: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    const empty = new ArrayBuffer(0);
    if (this.events.length === 0 && this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK)
      return { err: WASI_EAGAIN, buffer: empty };
    while (this.events.length === 0)
      if (await this.wait(workerId)) return { err: WASI_EINTR, buffer: empty };

    let size = 0;
    let count = 0;
    while (count < this.events.length && size + getSize(this.events[count]) <= len)
      size += getSize(this.events[count++]);
    if (count === 0) return { err: WASI_EINVAL, buffer: empty };

    const buffer = new ArrayBuffer(size);
    let offset = 0;
    for (const event of this.events.splice(0, count)) {
      const header = new DataView(buffer, offset, HEADER_SIZE);
      header.setInt32(0, event.id, true);
      header.setUint32(4, event.mask, true);
      header.setUint32(8, event.cookie, true);
      header.setUint32(12, getSize(event) - HEADER_SIZE, true);
      new Uint8Array(buffer, offset + HEADER_SIZE).set(event.name);
      offset += getSize(event);
    }
    return { err: WASI_ESUCCESS, buffer };
  }

  override async write(): Promise<{ err: number; written: bigint }> {
    return { err: constants.WASI_EBADF, written: 0n };
  }

  override interrupt(workerId: number): void {
    const interrupted = this.readers.filter(({ pid }) => pid === workerId);
    this.readers = this.readers.filter(({ pid }) => pid !== workerId);
    interrupted.forEach(({ resolve }) => resolve(true));
  }

  private get available(): number {
    return this.events.reduce((size, event) => size + getSize(event), 0);
  }

  override async addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    // It never becomes writable
    if (eventType === constants.WASI_EVENTTYPE_FD_WRITE) await new Promise(() => {});
    this.readers = this.readers.filter(({ pid }) => pid !== workerId);
    await this.wait(workerId);
    return { userdata, error: WASI_ESUCCESS, eventType, nbytes: BigInt(this.available) };
  }

  override async ioctl(request: number, buf: Uint8Array): Promise<number> {
    if (request !== FIONREAD || buf.byteLength < 4) return constants.WASI_ENOTTY;
    new DataView(buf.buffer, buf.byteOffset, 4).setInt32(0, this.available, true);
    return WASI_ESUCCESS;
  }

  override duplicateFd() {
    this.references++;
  }

  override async close(): Promise<number> {
    if (--this.references === 0) {
      this.watches.forEach(removeWatch);
      this.watches.clear();
    }
    return WASI_ESUCCESS;
  }
}

// The result is a descriptor for `init` and the number of the watch for `add`
export async function inotifyCall(
  processManager: ProcessManager,
  pid: number,
  args: InotifyArgs
): Promise<{ err: number; result?: number }> {
  const fds: FdTable = processManager.processInfos[pid].fds;
  if (args.op === "init") return { err: WASI_ESUCCESS, result: fds.addFile(new InotifyDescriptor()) };

  const entry: DescriptorEntry | undefined = fds.getFdEntry(args.fd);
  if (entry === undefined) return { err: constants.WASI_EBADF };
  if (!(entry.desc instanceof InotifyDescriptor)) return { err: WASI_EINVAL };
  if (args.op === "remove") return { err: entry.desc.remove(args.watch) };
  if (args.op !== "add" || (args.mask & ALL_EVENTS) === 0) return { err: WASI_EINVAL };

  const { err, desc } = await processManager.filesystem.open(
    args.path,
    args.mask & WatchFlag.DONT_FOLLOW ? 0 : constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
    args.mask & WatchFlag.ONLY_DIR ? constants.WASI_O_DIRECTORY : 0,
    0,
    // Fifos count descriptors that can read or write
    0n,
    0n,
    pid
  );
  if (err !== WASI_ESUCCESS) return { err };
  const path = desc.getPath();
  await desc.close();
  return { err, result: entry.desc.add(path, args.mask) };
}
