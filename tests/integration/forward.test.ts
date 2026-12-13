import { test, expect } from "vitest";
import { once } from "node:events";
import { WebSocket } from "ws";
import { base, table, connect, api, account, database } from "../fixture";
import { Store } from "../../src/store";
import { createApp } from "../../src/app";

test("a non-owner forwards setup, seat replacement and lobby audio", async () => {
  const t = await table();
  const old = connect(t.seatTokens[0]);
  await old.get();
  const host = await account(),
    guest = await account();
  const room = await api("tables", { private: true }, host.token, 201);
  await api(
    "tables/" + room.tableId + "/invite",
    { email: guest.email },
    host.token,
  );
  const joined = await api("tables/" + room.tableId + "/join", {}, guest.token);
  const db = new Store(database, "other");
  const app = await createApp(true, "", db);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const other = "http://127.0.0.1:" + app.address().port;
  const sockets: WebSocket[] = [];
  function open(url: string) {
    const ws = new WebSocket(url.replace("http", "ws"));
    sockets.push(ws);
    return ws;
  }
  try {
    expect(
      (
        await fetch(other + "/test/tables/" + t.tableId + "/start", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    const closed = once(old.socket, "close");
    const replacement = open(other + "/ws?token=" + t.seatTokens[0]);
    expect(
      JSON.parse(String((await once(replacement, "message"))[0])).turn,
    ).toBe(0);
    expect((await closed)[0]).toBe(4001);
    const voice = "/voice?id=" + room.tableId + "&token=";
    const x = open(base + voice + room.seatToken),
      y = open(other + voice + joined.seatToken);
    await Promise.all([x, y].map((s) => once(s, "message")));
    y.send(Buffer.from([7]));
    expect([...(await once(x, "message"))[0]]).toEqual([1, 7]);
  } finally {
    sockets.forEach((s) => s.terminate());
    await app.shutdown();
  }
});
