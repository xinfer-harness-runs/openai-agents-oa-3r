import { readFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";

function cgroup(key: string) {
  try {
    return readFileSync("/sys/fs/cgroup/" + key, "utf8").trim();
  } catch {
    return "";
  }
}
export class Load {
  cpu = 0;
  memory = 0;
  private history: { time: number; used: number }[] = [];
  constructor(
    private read = cgroup,
    private now = () => performance.now(),
  ) {
    this.sample();
  }
  sample() {
    const [quota, period] = this.read("cpu.max").split(" ").map(Number);
    const micros = Number(
      this.read("cpu.stat").match(/usage_usec\s+(\d+)/)?.[1],
    );
    const limit = Number(this.read("memory.max"));
    this.memory = limit
      ? Number(this.read("memory.current")) / limit
      : 1 - freemem() / totalmem();
    const used =
      quota && Number.isFinite(micros)
        ? ((micros / 1000) * period) / quota
        : cpus().reduce(
            (sum, { times: t }) => sum + t.user + t.sys + t.nice + t.irq,
            0,
          ) / cpus().length;
    const time = this.now();
    this.history.push({ time, used });
    while (this.history.length > 1 && this.history[1].time <= time - 5000)
      this.history.shift();
    const first = this.history[0];
    if (time > first.time)
      this.cpu = Math.min(
        1,
        Math.max(0, (used - first.used) / (time - first.time)),
      );
  }
}
