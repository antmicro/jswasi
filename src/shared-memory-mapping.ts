import * as constants from "./constants.js";
import type { Attachment } from "./shared-memory.js";

const SYNC_INTERVAL = 16;
const LOCK_TIMEOUT = 100;

// Fields of the header of a segment
const CHANGES = 0;
const LOCK = 1;

// Syscalls that can tell another process to look at shared memory
const NOTIFYING_SYSCALLS = new Set([
  "fd_write",
  "fd_pwrite",
  "kill",
  "proc_exit",
  "spawn",
  "fork",
  "shmdt",
]);

type Mapping = {
  header: Int32Array;
  target: Uint32Array;
  // Contents at the last synchronization, it shows who changed a word
  known: Uint32Array;
  // Used to read the segment
  current?: Uint32Array;
  address: number;
  isReadOnly: boolean;
  // Number of changes in the last synchronization
  changes: number;
};

// Bytes of `value` that are different from `known`
function changedBytes(value: number, known: number): number {
  const difference = value ^ known;
  let mask = 0;
  for (let byte = 0xff; byte !== 0; byte <<= 8) if (difference & byte) mask |= byte;
  return mask;
}

// The process has copies of its segments in its own memory. Changes are written
// before the process notifies another one, and read after it waited for the
// kernel. Programs that use pipes, sockets or signals to take turns work, but
// locks inside of shared memory do not.
export class SharedMemoryMappings {
  private mappings: Mapping[] = [];
  private nextSync: number = 0;

  constructor(
    private buffer: SharedArrayBuffer,
    private getMemory: () => ArrayBuffer
  ) {}

  // `isInherited` if the memory of the process already has the contents
  attach(attachment: Attachment, isInherited: boolean = false) {
    const { address, offset, size, isReadOnly } = attachment;
    const words = Math.ceil(size / 4);
    const header = new Int32Array(this.buffer, offset, 2);
    const changes = Atomics.load(header, CHANGES);
    const target = new Uint32Array(
      this.buffer,
      offset + constants.SHARED_MEMORY_HEADER_SIZE,
      words
    );
    const copy = new Uint32Array(this.getMemory(), address, words);
    if (!isInherited) copy.set(target);
    this.mappings.push({
      header,
      target,
      known: copy.slice(),
      address,
      isReadOnly,
      // The parent can have changes after the copy of its memory
      changes: isInherited ? changes - 1 : changes,
    });
  }

  isAttached(address: number): boolean {
    return this.mappings.some((mapping) => mapping.address === address);
  }

  detach(address: number) {
    this.mappings = this.mappings.filter((mapping) => mapping.address !== address);
  }

  beforeSyscall(name: string) {
    if (this.mappings.length === 0) return;
    if (NOTIFYING_SYSCALLS.has(name)) this.write();
    // Other processes can also look from time to time
    else if (name === "poll_oneoff") this.writeSometimes();
  }

  afterSyscall() {
    for (const mapping of this.mappings)
      if (Atomics.load(mapping.header, CHANGES) !== mapping.changes) this.synchronize(mapping);
  }

  // The program computes and does not call the kernel
  duringComputation() {
    if (this.mappings.length === 0) return;
    this.writeSometimes();
    this.afterSyscall();
  }

  private writeSometimes() {
    if (Date.now() >= this.nextSync) this.write();
  }

  private write() {
    this.nextSync = Date.now() + SYNC_INTERVAL;
    for (const mapping of this.mappings)
      if (!mapping.isReadOnly) this.synchronize(mapping);
  }

  private synchronize(mapping: Mapping) {
    const { header } = mapping;
    // A process that was killed here can not release the segment
    while (Atomics.compareExchange(header, LOCK, 0, 1) !== 0)
      if (Atomics.wait(header, LOCK, 1, LOCK_TIMEOUT) === "timed-out") break;

    const changes = Atomics.load(header, CHANGES);
    const isChanged = this.exchange(mapping, changes !== mapping.changes);
    mapping.changes = changes;
    if (isChanged) {
      Atomics.add(header, CHANGES, 1);
      mapping.changes++;
    }

    Atomics.store(header, LOCK, 0);
    Atomics.notify(header, LOCK, 1);
  }

  // Returns true if this process changed the segment
  private exchange(mapping: Mapping, hasOtherChanges: boolean): boolean {
    const { target, known } = mapping;
    const words = known.length;
    const copy = new Uint32Array(this.getMemory(), mapping.address, words);
    // Access to single words of a growable buffer is slow, so use larger blocks
    let current = known;
    if (hasOtherChanges) {
      current = mapping.current ??= new Uint32Array(words);
      current.set(target);
    }

    let start = -1;
    let isChanged = false;
    for (let i = 0; i < words; i++) {
      const value = copy[i];
      const old = known[i];
      const other = current[i];
      if (value === old) {
        if (other !== old) copy[i] = known[i] = other;
        if (start >= 0) {
          target.set(copy.subarray(start, i), start);
          start = -1;
        }
        continue;
      }
      if (other !== old) {
        // Another process can have changed other bytes of the word
        const mask = changedBytes(value, old);
        copy[i] = (value & mask) | (other & ~mask);
      }
      known[i] = copy[i];
      if (start < 0) start = i;
      isChanged = true;
    }
    if (start >= 0) target.set(copy.subarray(start), start);
    return isChanged;
  }
}
