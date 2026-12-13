import { test, expect, vi } from "vitest";
import pg from "pg";
import { Store } from "../../src/store";
import { createApp } from "../../src/app";
import { once } from "node:events";

test("concurrent setup, shared mail, balanced reservations, busy rejection and takeover", async () => {
  const url = new URL(process.env.DATABASE_URL!);
  const schema = "owners_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query("create schema " + schema);
  url.searchParams.set("options", "-c search_path=" + schema);
  const a = new Store(url.href, "one"),
    b = new Store(url.href, "two");
  vi.stubEnv("EMAIL_PROVIDER", "test");
  const apps = await Promise.all([a, b].map((s) => createApp(true, "", s)));
  try {
    const [x, y] = await Promise.all(
      apps.map(async (app) => {
        app.listen(0, "127.0.0.1");
        await once(app, "listening");
        return "http://127.0.0.1:" + app.address().port;
      }),
    );
    const post = (path: string, data: object) =>
      fetch(x + path, { method: "POST", body: JSON.stringify(data) });
    await post("/api/signup", {
      displayName: "a",
      email: "a@b.co",
      password: "password",
    });
    expect(
      await (await fetch(y + "/test/emails?to=a@b.co")).json(),
    ).toHaveLength(1);
    const create = () => post("/test/tables", { seats: Array(4).fill("open") });
    const owner = async (id: string) =>
      (await (await fetch(x + "/test/tables/" + id)).json()).copy;
    const names = await Promise.all(
      Array.from({ length: 10 }, async () =>
        owner((await (await create()).json()).tableId),
      ),
    );
    expect(names.filter((n) => n === "one")).toHaveLength(5);
    for (const store of [a, b])
      vi.spyOn(store.load, "sample").mockImplementation(() => {});
    a.load.cpu = 0.9;
    await vi.waitFor(async () =>
      expect(
        (await a.db.query("select cpu from copies where name='one'")).rows[0]
          .cpu,
      ).toBe(0.9),
    );
    const t = await (await create()).json();
    expect(await owner(t.tableId)).toBe("two");
    b.load.memory = 0.81;
    await vi.waitFor(async () => expect((await create()).status).toBe(503));
    await apps.pop()!.shutdown();
    await vi.waitFor(async () => expect(await owner(t.tableId)).toBe("one"), {
      timeout: 3000,
    });
  } finally {
    vi.unstubAllEnvs();
    await Promise.all(apps.map((app) => app.shutdown()));
    await admin.query("drop schema " + schema + " cascade");
    await admin.end();
  }
});
