import { ProcessInfo, FdTable } from "../../src/process-manager";
import { Filesystem } from "../../src/filesystem/filesystem"

// @ts-ignore
export class DummyFilesystem implements Filesystem {
  fsname(): string {
    return "DummyFilesystem";
  }
}

export function dummyProcessInfos(pid: number): Record<number, ProcessInfo> {
  let pinfos: Record<number, ProcessInfo> = {};

  pinfos[pid] = {
    id: pid,
    pid: pid,
    tgid: pid,
    cmd: "foo",
    // @ts-ignore
    worker: undefined,
    fds: new FdTable({}),
    parentId: null,
    parentLock: null,
    callback: async () => {},
    env: {
      foo: "bar",
      bar: "baz",
    },
    cwd: "bar",
    isJob: false,
    tty: null,
    isForeground: false,
    children: [],
    pgid: pid,
    sid: pid,
    args: ["foo", "bar"],
    cpuTime: 0,
    runningSince: null,
    runningTime: 0,
    isWaiting: true,
    signalState: new Int32Array(3),
    timestamp: Date.now(),
  };

  return pinfos;
}

export function dummyThreadInfos(tgid: number, pid: number): Record<number, ProcessInfo> {
  if (tgid === pid)
    throw new RangeError("Thread should have different tgid and pid");

  let pinfos: Record<number, ProcessInfo> = {};

  pinfos[pid] = {
    id: pid,
    pid: pid,
    tgid: tgid,
    cmd: "oof",
    // @ts-ignore
    worker: undefined,
    fds: new FdTable({}),
    parentId: null,
    parentLock: null,
    callback: async () => {},
    env: {
      foo: "bar",
      bar: "baz",
    },
    cwd: "bar",
    isJob: false,
    tty: null,
    isForeground: false,
    children: [],
    pgid: tgid,
    sid: tgid,
    args: ["foo", "bar"],
    cpuTime: 0,
    runningSince: null,
    runningTime: 0,
    isWaiting: true,
    signalState: new Int32Array(3),
    timestamp: Date.now(),
  }

  return pinfos
}
