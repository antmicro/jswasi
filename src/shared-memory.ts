import * as constants from "./constants.js";

// System V shared memory. All segments are in one growable buffer that each
// process gets when it starts, because a running worker can not receive another
// one. WebAssembly can not map it, so processes have copies of segments, see
// shared-memory-mapping.ts.

const MAX_SIZE = 128 * 1024 * 1024;
const GROWTH = 1024 * 1024;
const ALIGNMENT = constants.SHARED_MEMORY_HEADER_SIZE;

const IPC_PRIVATE = 0;
const IPC_CREAT = 0o1000;
const IPC_EXCL = 0o2000;
const MODE = 0o777;

// Older browsers do not have growable buffers
type GrowableBuffer = SharedArrayBuffer & { grow(size: number): void };

type Segment = {
  id: number;
  key: number;
  // Position of the header, the data is after it
  offset: number;
  size: number;
  mode: number;
  creator: number;
  lastUser: number;
  attachTime: number;
  detachTime: number;
  changeTime: number;
  attachments: number;
  // It exists until the last process detaches it
  isRemoved: boolean;
};

export type Attachment = {
  address: number;
  offset: number;
  size: number;
  isReadOnly: boolean;
};
type ProcessAttachment = Attachment & { segment: Segment };

const align = (value: number, alignment: number) =>
  Math.ceil(value / alignment) * alignment;
const now = () => Math.floor(Date.now() / 1000);

export class SharedMemory {
  // Undefined if the browser does not support it
  public readonly buffer: SharedArrayBuffer | undefined = undefined;
  // Sorted by the offset
  private segments: Segment[] = [];
  private attachments = new Map<number, ProcessAttachment[]>();
  private nextId: number = 0;

  constructor() {
    // The page does not have it before the service worker sets the headers
    if (typeof SharedArrayBuffer === "undefined") return;
    if (!("grow" in SharedArrayBuffer.prototype)) return;
    try {
      // @ts-ignore
      this.buffer = new SharedArrayBuffer(0, { maxByteLength: MAX_SIZE });
    } catch (_) {
      // There is not enough address space
    }
  }

  private find(id: number): Segment | undefined {
    return this.segments.find((segment) => segment.id === id);
  }

  get(
    key: number,
    size: number,
    flags: number,
    pid: number
  ): { err: number; id?: number } {
    if (this.buffer === undefined) return { err: constants.WASI_ENOSYS };

    const existing =
      key === IPC_PRIVATE
        ? undefined
        : this.segments.find((segment) => segment.key === key && !segment.isRemoved);
    if (existing !== undefined) {
      if (flags & IPC_CREAT && flags & IPC_EXCL) return { err: constants.WASI_EEXIST };
      if (size > existing.size) return { err: constants.WASI_EINVAL };
      return { err: constants.WASI_ESUCCESS, id: existing.id };
    }
    if (key !== IPC_PRIVATE && !(flags & IPC_CREAT))
      return { err: constants.WASI_ENOENT };
    if (size <= 0) return { err: constants.WASI_EINVAL };

    const offset = this.allocate(size);
    if (offset === undefined) return { err: constants.WASI_ENOMEM };
    const segment = {
      id: this.nextId++,
      key,
      offset,
      size,
      mode: flags & MODE,
      creator: pid,
      lastUser: 0,
      attachTime: 0,
      detachTime: 0,
      changeTime: now(),
      attachments: 0,
      isRemoved: false,
    };
    this.segments.push(segment);
    this.segments.sort((a, b) => a.offset - b.offset);
    return { err: constants.WASI_ESUCCESS, id: segment.id };
  }

  // Use the first hole that is large enough
  private allocate(size: number): number | undefined {
    const total = align(constants.SHARED_MEMORY_HEADER_SIZE + size, ALIGNMENT);
    let offset = 0;
    for (const segment of this.segments) {
      if (segment.offset - offset >= total) break;
      offset = align(
        segment.offset + constants.SHARED_MEMORY_HEADER_SIZE + segment.size,
        ALIGNMENT
      );
    }

    const end = offset + total;
    if (end > MAX_SIZE) return undefined;
    if (end > this.buffer.byteLength)
      try {
        (this.buffer as GrowableBuffer).grow(Math.min(align(end, GROWTH), MAX_SIZE));
      } catch (_) {
        return undefined;
      }
    new Uint8Array(this.buffer, offset, total).fill(0);
    return offset;
  }

  // struct shmid_ds without times of 64 bits
  status(id: number): { err: number; fields?: number[] } {
    const segment = this.find(id);
    if (segment === undefined) return { err: constants.WASI_EINVAL };
    return {
      err: constants.WASI_ESUCCESS,
      fields: [
        segment.size,
        segment.key,
        segment.mode | (segment.isRemoved ? constants.SHARED_MEMORY_REMOVED : 0),
        segment.attachments,
        segment.creator,
        segment.lastUser,
        segment.attachTime,
        segment.detachTime,
        segment.changeTime,
      ],
    };
  }

  attach(
    pid: number,
    id: number,
    address: number,
    isReadOnly: boolean
  ): { err: number; attachment?: Attachment } {
    const segment = this.find(id);
    if (segment === undefined || address % 4 !== 0) return { err: constants.WASI_EINVAL };

    const { offset, size } = segment;
    const attachment = { address, offset, size, isReadOnly, segment };
    this.attachments.set(pid, [...(this.attachments.get(pid) ?? []), attachment]);
    segment.attachments++;
    segment.attachTime = now();
    segment.lastUser = pid;
    return { err: constants.WASI_ESUCCESS, attachment };
  }

  private release(pid: number, { segment }: ProcessAttachment) {
    segment.attachments--;
    segment.detachTime = now();
    segment.lastUser = pid;
    this.freeUnused(segment);
  }

  private freeUnused(segment: Segment) {
    if (segment.isRemoved && segment.attachments === 0)
      this.segments = this.segments.filter((other) => other !== segment);
  }

  detach(pid: number, address: number): number {
    const attachments = this.attachments.get(pid) ?? [];
    const attachment = attachments.find((other) => other.address === address);
    if (attachment === undefined) return constants.WASI_EINVAL;

    this.attachments.set(
      pid,
      attachments.filter((other) => other !== attachment)
    );
    this.release(pid, attachment);
    return constants.WASI_ESUCCESS;
  }

  // The process terminates, or another program replaces it
  detachAll(pid: number) {
    const attachments = this.attachments.get(pid) ?? [];
    this.attachments.delete(pid);
    attachments.forEach((attachment) => this.release(pid, attachment));
  }

  attachmentsOf(pid: number): Attachment[] {
    return (this.attachments.get(pid) ?? []).map(
      ({ address, offset, size, isReadOnly }) => ({ address, offset, size, isReadOnly })
    );
  }

  // A forked process has the same attachments as its parent
  inherit(parentPid: number, pid: number) {
    const attachments = this.attachments.get(parentPid);
    if (attachments === undefined) return;
    this.attachments.set(pid, [...attachments]);
    attachments.forEach(({ segment }) => segment.attachments++);
  }

  remove(id: number): number {
    const segment = this.find(id);
    if (segment === undefined) return constants.WASI_EINVAL;
    segment.isRemoved = true;
    segment.key = IPC_PRIVATE;
    this.freeUnused(segment);
    return constants.WASI_ESUCCESS;
  }
}
