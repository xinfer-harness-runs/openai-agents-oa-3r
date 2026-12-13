import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { WebSocket } from "ws";

test.each(["SIGKILL", "SIGSTOP"] as const)(
  "pnpm cluster places on a free copy, plays across copies and recovers after %s",
  async (signal) => {
    const url = new URL(process.env.DATABASE_URL!);
    const schema = "cluster_" + crypto.randomUUID().replaceAll("-", "");
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    await db.query("create schema " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const child = spawn("pnpm", ["start:cluster"], {
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        TEST_MODE: "1",
        EMAIL_PROVIDER: "",
        PORT: "0",
        DATABASE_URL: url.href,
      },
    });
    const sockets: WebSocket[] = [];
    let frozen: number | undefined;
    try {
      const lines = createInterface({ input: child.stdout });
      const config = await new Promise<any>((resolve, reject) => {
        lines.on("line", (line) => {
          if (line.startsWith('{"proxy"')) resolve(JSON.parse(line));
        });
        child.on("exit", () => reject(Error("cluster stopped")));
      });
      const { proxy, copies } = config;
      const [a, b] = copies;
      const get = async (url: string) => (await fetch(url)).json();
      const post = async (url: string, data = {}, token = "") => {
        const res = await fetch(url, {
          method: "POST",
          body: JSON.stringify(data),
          headers: { authorization: "Bearer " + token },
        });
        expect(res.ok, url + " " + res.status).toBe(true);
        return res.json();
      };
      expect((await get(proxy + "/health")).ok).toBe(true);
      const users = await Promise.all(
        copies.map(async ({ url, name }) => {
          const data = {
            displayName: name,
            email: name + "@example.org",
            password: "password",
          };
          await post(url + "/api/signup", data);
          return post(url + "/api/signin", data);
        }),
      );
      const make = () =>
        post(proxy + "/test/tables", {
          seats: [
            { userId: users[0].userId },
            { userId: users[1].userId },
            "open",
            "open",
          ],
          firstLeader: 0,
          clockSeconds: 30,
        });
      const owner = async (t) =>
        (await get(b.url + "/test/tables/" + t.tableId)).copy;
      // Publish a busy heartbeat immediately after the real sample.
      const beat = async () =>
        (
          await db.query(
            "select expires from " + schema + ".copies where name=$1",
            [a.name],
          )
        ).rows[0].expires.getTime();
      const before = await beat();
      await vi.waitFor(async () =>
        expect(await beat()).toBeGreaterThan(before),
      );
      await db.query("update " + schema + ".copies set cpu=.95 where name=$1", [
        a.name,
      ]);
      const t = await make();
      expect(await owner(t)).toBe(b.name);
      await post(a.url + "/test/tables/" + t.tableId + "/start");
      const match = await fetch(b.url + "/api/matches/" + t.matchId, {
        headers: { authorization: "Bearer " + users[0].token },
      });
      expect(match.status).toBe(200);
      function seat(url: string, n: number) {
        const ws = new WebSocket(
          url.replace("http", "ws") + "/ws?token=" + t.seatTokens[n],
        );
        sockets.push(ws);
        return ws;
      }
      const state = async (ws: WebSocket) =>
        JSON.parse(String((await once(ws, "message"))[0]));
      const x = seat(a.url, 0),
        y = seat(b.url, 1);
      const [v, w] = await Promise.all([state(x), state(y)]);
      const start = Date.now();
      x.send(JSON.stringify({ type: "play", cards: [v.hand[0]] }));
      expect((await state(y)).turn).toBe(1);
      expect(Date.now() - start).toBeLessThan(1000);
      const killed = Date.now();
      if (signal === "SIGSTOP") frozen = b.pid;
      process.kill(b.pid, signal);
      await vi.waitFor(
        async () =>
          expect(
            await (
              await get(a.url + "/test/tables/" + t.tableId)
            ).copy,
          ).toBe(a.name),
        { timeout: 12000, interval: 100 },
      );
      const resumed = seat(proxy, 1);
      const next = await state(resumed);
      expect(Date.now() - killed).toBeLessThan(15000);
      expect(next).toMatchObject({
        hand: w.hand,
        turn: 1,
        cardsLeft: [26, 27, 27, 27],
      });
      expect(next.remainingMs).toBeGreaterThan(28500);
      resumed.send('{"type":"pass"}');
      expect((await state(resumed)).turn).toBe(2);
      if (frozen) {
        const closed = once(y, "close");
        const stale = vi.fn();
        y.on("message", stale);
        y.send('{"type":"pass"}');
        process.kill(frozen, "SIGCONT");
        frozen = undefined;
        await closed;
        expect(stale).not.toHaveBeenCalled();
        await vi.waitFor(async () => expect(await owner(t)).toBe(a.name), {
          timeout: 3500,
        });
        expect((await state(seat(b.url, 3))).turn).toBe(2);
      }
    } finally {
      if (frozen) process.kill(frozen, "SIGCONT");
      sockets.forEach((s) => s.terminate());
      if (child.exitCode === null) {
        const exit = once(child, "exit");
        process.kill(-child.pid!, "SIGTERM");
        await exit;
      }
      await db.query("drop schema " + schema + " cascade");
      await db.end();
    }
  },
  25000,
);
