import { test, expect } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager, major } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import * as constants from "../../src/constants";

const { WASI_ESUCCESS, WASI_ENXIO } = constants;
const READ = constants.WASI_EXT_RIGHTS_STDIN;

test("Terminal device should depend on the process", async () => {
  const tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  const processInfos: any = {
    1: { tty: { maj: major.MAJ_HTERM, min: 1 } },
    2: { tty: null },
  };
  const driverManager = new DriverManager();
  await tfs.createDir("/dev");
  await tfs.addMountFs("/dev", await createDeviceFilesystem(driverManager, { processInfos } as any));
  const opened: number[] = [];
  const desc = (await tfs.open("/dev/null")).desc;
  driverManager.getDriver(major.MAJ_HTERM).getDesc = async (min) => {
    opened.push(min);
    return { err: WASI_ESUCCESS, desc };
  };

  const open = async (pid: number) => (await tfs.open("/dev/tty", 0, 0, 0, READ, READ, pid)).err;
  expect(await open(1)).toBe(WASI_ESUCCESS);
  expect(opened).toEqual([1]);
  expect(await open(2)).toBe(WASI_ENXIO);
  const info = await tfs.open("/dev/tty", 0, 0, 0, 0n, 0n, 2);
  expect((await info.desc.getFilestat()).filestat.filetype).toBe(
    constants.WASI_FILETYPE_CHARACTER_DEVICE
  );
  expect(await open(-1)).toBe(WASI_ENXIO);
});
