import { describe, test, expect, beforeEach } from "@jest/globals";
import { getBootMessages, KernelLog, logLevel } from "../../src/kernel-log";

describe("Test kernel log", () => {
  let log: KernelLog;
  const read = (size: number = KernelLog.size) =>
    new TextDecoder().decode(log.read(size));

  beforeEach(() => {
    log = new KernelLog();
    log.add("[1] first");
    log.add("[2] second\nline", logLevel.ERROR);
  });

  test("Messages should have a level and one line", () => {
    expect(read()).toBe("<6>[1] first\n<3>[2] second line\n");
  });

  test("Small buffers should get the newest complete messages", () => {
    expect(read(25)).toBe("<3>[2] second line\n");
    expect(read(5)).toBe("");
  });

  test("Cleared messages should not be read again", () => {
    log.clear();
    expect(read()).toBe("");
    log.add("[3] third");
    expect(read()).toBe("<6>[3] third\n");
  });

  test("Old messages should be removed from a full buffer", () => {
    log.clear();
    const text = "x".repeat(1000);
    for (let i = 0; i < 100; i++) log.add(`${i} ${text}`);
    const lines = read().split("\n");
    expect(read().length).toBeLessThanOrEqual(KernelLog.size);
    expect(lines[lines.length - 2].startsWith("<6>99 ")).toBe(true);
    expect(lines.length).toBeGreaterThan(60);
  });

  test("The first messages should show the version, memory and processors", () => {
    const memory = { total: 4096 * 1024, used: 96 * 1024 };
    const [version, ...rest] = getBootMessages(memory, 8);
    expect(version).toMatch(/^jswasi version /);
    expect(rest).toEqual([
      "Memory: 4000K/4096K available (96K reserved)",
      "smp: Brought up 1 node, 8 CPUs",
    ]);
    expect(getBootMessages(memory, 1)[2]).toBe("smp: Brought up 1 node, 1 CPU");
  });
});
