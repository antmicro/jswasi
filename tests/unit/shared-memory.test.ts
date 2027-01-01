import { describe, test, expect, beforeEach } from "@jest/globals";
import { SharedMemory } from "../../src/shared-memory";
import { SharedMemoryMappings } from "../../src/shared-memory-mapping";
import * as constants from "../../src/constants";

const PID = 1;
const OTHER_PID = 2;
const IPC_CREAT = 0o1000;
const IPC_EXCL = 0o2000;
const KEY = 5;
const ADDRESS = 16;

let shared: SharedMemory;
const create = (size: number = 8, key: number = 0) =>
  shared.get(key, size, IPC_CREAT | 0o600, PID).id;

beforeEach(() => {
  shared = new SharedMemory();
});

describe("Test segments of shared memory", () => {
  test("Segments should be found by their key", () => {
    expect(shared.get(KEY, 8, 0, PID).err).toBe(constants.WASI_ENOENT);
    const id = create(8, KEY);
    expect(shared.get(KEY, 4, 0, OTHER_PID)).toEqual({ err: 0, id });
    expect(shared.get(KEY, 9, 0, PID).err).toBe(constants.WASI_EINVAL);
    expect(shared.get(KEY, 8, IPC_CREAT | IPC_EXCL, PID).err).toBe(
      constants.WASI_EEXIST
    );
    expect(create()).not.toBe(create());
  });

  test("Removed segment should exist until the last process detaches it", () => {
    const id = create();
    shared.attach(PID, id, ADDRESS, false);
    shared.inherit(PID, OTHER_PID);
    expect(shared.remove(id)).toBe(constants.WASI_ESUCCESS);
    expect(shared.detach(PID, ADDRESS)).toBe(constants.WASI_ESUCCESS);
    expect(shared.detach(PID, ADDRESS)).toBe(constants.WASI_EINVAL);
    expect(shared.status(id).fields[3]).toBe(1);
    shared.detachAll(OTHER_PID);
    expect(shared.status(id).err).toBe(constants.WASI_EINVAL);
  });

  test("Memory should be used again and be empty", () => {
    const [first, second] = [create(100), create(100)];
    const { attachment } = shared.attach(PID, first, ADDRESS, false);
    const { offset } = attachment;
    new Uint8Array(shared.buffer, offset).fill(1);
    shared.detach(PID, ADDRESS);
    shared.remove(first);
    const third = shared.attach(PID, create(50), ADDRESS, false).attachment;
    expect(third.offset).toBe(offset);
    const data = new Uint8Array(
      shared.buffer, offset + constants.SHARED_MEMORY_HEADER_SIZE, 50
    );
    expect(data.every((byte) => byte === 0)).toBe(true);
    expect(shared.status(second).err).toBe(constants.WASI_ESUCCESS);
  });

  test("Kernel should start without SharedArrayBuffer", () => {
    const { SharedArrayBuffer } = globalThis;
    try {
      delete globalThis.SharedArrayBuffer;
      shared = new SharedMemory();
    } finally {
      globalThis.SharedArrayBuffer = SharedArrayBuffer;
    }
    expect(shared.get(0, 8, 0, PID).err).toBe(constants.WASI_ENOSYS);
  });

  test("Too large segments should not be created", () => {
    expect(shared.get(0, 2 ** 30, 0, PID).err).toBe(constants.WASI_ENOMEM);
    expect(shared.get(0, 0, 0, PID).err).toBe(constants.WASI_EINVAL);
  });
});

describe("Test copies of shared memory", () => {
  let first: Uint8Array;
  let second: Uint8Array;
  let firstMappings: SharedMemoryMappings;
  let secondMappings: SharedMemoryMappings;

  beforeEach(() => {
    const id = create();
    const attach = (pid: number) => {
      const memory = new ArrayBuffer(64);
      const mappings = new SharedMemoryMappings(shared.buffer, () => memory);
      mappings.attach(shared.attach(pid, id, ADDRESS, false).attachment);
      return { bytes: new Uint8Array(memory, ADDRESS, 8), mappings };
    };
    ({ bytes: first, mappings: firstMappings } = attach(PID));
    ({ bytes: second, mappings: secondMappings } = attach(OTHER_PID));
  });

  test("Changes should be visible after a write", () => {
    first[1] = 5;
    firstMappings.beforeSyscall("fd_read");
    secondMappings.afterSyscall();
    expect(second[1]).toBe(0);
    firstMappings.beforeSyscall("fd_write");
    secondMappings.afterSyscall();
    expect(second[1]).toBe(5);
  });

  test("Changes of different bytes in a word should be joined", () => {
    first[0] = 1;
    second[1] = 2;
    firstMappings.beforeSyscall("fd_write");
    secondMappings.beforeSyscall("fd_write");
    firstMappings.afterSyscall();
    for (const bytes of [first, second]) expect([...bytes.slice(0, 2)]).toEqual([1, 2]);
  });

  test("Detached memory should not change", () => {
    secondMappings.detach(ADDRESS);
    first[0] = 1;
    firstMappings.beforeSyscall("kill");
    secondMappings.afterSyscall();
    expect(second[0]).toBe(0);
  });
});
