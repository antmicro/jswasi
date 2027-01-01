import { describe, test, expect } from "@jest/globals";
import { FdTable } from "../../src/process-manager";
import * as constants from "../../src/constants";

const descriptor = (): any => ({
  getFdstat: () => ({ fs_flags: 0 }),
  duplicateFd: () => {},
});

describe("Test numbers of descriptors", () => {
  test("New descriptor should have the lowest free number", () => {
    const table = new FdTable({});
    for (let fd = 0; fd < 5; fd++) expect(table.addFile(descriptor())).toBe(fd);
    table.duplicateFd(0, 255);
    for (const fd of [255, 3, 1]) table.freeFd(fd);
    for (const fd of [1, 3, 5]) expect(table.addFile(descriptor())).toBe(fd);
  });

  test("Numbers should be free in a new program after close on exec", () => {
    const table = new FdTable({});
    for (let fd = 0; fd < 3; fd++) table.addFile(descriptor());
    table.duplicateFd(0, 255);
    for (const fd of [1, 255])
      table.getFdEntry(fd).fdFlags = constants.WASI_EXT_FDFLAG_CLOEXEC;
    const program = table.clone();
    for (const fd of [1, 3, 4]) expect(program.addFile(descriptor())).toBe(fd);
    expect(table.addFile(descriptor())).toBe(3);
  });
});
