import { expect, test } from "vitest";
import { Load } from "../../src/load";
test("container shares use total usage over the last five seconds", () => {
  const files: Record<string, string> = {
    "cpu.max": "150000 100000",
    "memory.current": "81",
    "memory.max": "100",
  };
  let time = 0,
    usage = 0;
  const load = new Load(
    (key) => (key === "cpu.stat" ? "usage_usec " + usage : files[key]),
    () => time,
  );
  for (let i = 0; i < 7; i++) {
    time += 1000;
    usage += i < 2 ? 0 : 1350000;
    load.sample();
  }
  expect(load.cpu).toBeCloseTo(0.9);
  expect(load.memory).toBe(0.81);
});
test("half a second of startup load consumes one tenth of a five-second CPU budget", () => {
  let time = 0;
  const load = new Load(
    (key) =>
      key === "cpu.max"
        ? "100000 100000"
        : key === "cpu.stat"
          ? "usage_usec " + time * 1000
          : "0",
    () => time,
  );
  time = 500;
  load.sample();
  expect(load.cpu).toBeCloseTo(0.1);
});
