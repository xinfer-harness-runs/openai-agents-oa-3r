import { vi } from "vitest";
import { Table } from "../../src/table";
import { expect, test } from "vitest";
import { base, post, table, start } from "../fixture";
import { connect } from "../fixture";
import { once } from "node:events";
import { deck, hint } from "../../src/rules/cards";
test("health, independent tables, seat privacy, ordered errors and reconnect", async () => {
  expect(await (await fetch(base + "/health")).json()).toEqual({
    ok: true,
    copy: expect.any(String),
    cpu: expect.any(Number),
    memory: expect.any(Number),
    tables: 0,
  });
  await once(connect("unknown").socket, "close");
  const [a, b] = await Promise.all([table({ deck: deck() }), table()]);
  const x = connect(a.seatTokens[0]),
    y = connect(a.seatTokens[1]),
    z = connect(b.seatTokens[0]);
  for (const c of [x, y, z]) expect((await c.get()).phase).toBe("waiting");
  await Promise.all([start(a.tableId), start(b.tableId)]);
  expect((await x.get()).hand[0]).toBe("2S");
  expect((await y.get()).hand[0]).toBe("2H");
  expect((await z.get()).tableId).toBe(b.tableId);
  for (const [client, msg, code] of [
    [y, "{", "badMessage"],
    [y, { type: "play" }, "badMessage"],
    [y, { type: "play", cards: ["X"] }, "notYourTurn"],
    [x, { type: "play", cards: ["2S", "2S", "2S"] }, "badCards"],
    [x, { type: "pass" }, "illegal"],
  ]) {
    client.send(msg);
    expect((await client.get()).code).toBe(code);
  }
  x.send({ type: "play", cards: ["2S"] });
  expect((await y.get()).turn).toBe(1);
  x.socket.close();
  expect((await connect(a.seatTokens[0]).get()).hand).toHaveLength(26);
  expect((await connect(b.seatTokens[0]).get()).turn).toBe(0);
});
test("leader waits, then follower passes automatically", async () => {
  const a = await table({ clockSeconds: 0.12 });
  await start(a.tableId);
  const c = connect(a.seatTokens[0]);
  const s = await c.get();
  expect((await c.get()).timeout).toEqual({ seat: 0, action: "wait" });
  c.send({ type: "play", cards: [s.hand[0]] });
  expect((await c.get()).timeout).toBeNull();
  expect((await c.get()).timeout).toEqual({ seat: 1, action: "pass" });
});
test("play alongside three bots until a match finishes", async () => {
  const a = await table({
    seats: ["open", "bot", "bot", "bot"],
    botDelayMs: 0,
    levels: ["A", "A"],
  });
  const c = connect(a.seatTokens[0]);
  await start(a.tableId);
  for (let step = 0; step < 5000; step++) {
    const s = await c.get();
    expect(s.type).toBe("state");
    if (s.phase === "matchOver") {
      expect(s.finished).toHaveLength(4);
      return;
    }
    if (s.phase === "handOver") await start(a.tableId);
    if (!s.pending.includes(0)) continue;
    if (s.phase === "play") {
      const cards = hint(s.hand, s.handLevel, s.reading);
      c.send(cards.length ? { type: "play", cards } : { type: "pass" });
    } else c.send({ type: s.phase, card: s.eligible[0] });
  }
  throw Error("match stalled");
}, 20000);
test("double tribute preserves the second deadline and cancels the first giver timer", async () => {
  const a = await table({ clockSeconds: 0.25, deck: deck() });
  const cs = a.seatTokens.map(connect);
  const states = () => Promise.all(cs.map((c) => c.get()));
  await states();
  await start(a.tableId);
  let views = await states();
  while (views[0].phase === "play") {
    const { turn, trick } = views[0];
    cs[turn].send(
      trick.top
        ? { type: "pass" }
        : { type: "play", cards: [views[turn].hand[0]] },
    );
    views = await states();
  }
  expect(views[0].finished).toEqual([0, 2, 3, 1]);
  const future = deck().sort((a, b) => Number(b === "BJ") - Number(a === "BJ"));
  await post("/test/tables/" + a.tableId + "/deck", { deck: future });
  await start(a.tableId);
  views = await states();
  const actions = vi.spyOn(Table.prototype, "receive");
  cs[3].send({ type: "tribute", card: views[3].eligible[0] });
  views = await states();
  expect(views[0].pending).toEqual([1]);
  views = await states();
  expect(views[0].timeout).toEqual({ seat: 1, action: "tribute" });
  expect(
    actions.mock.calls
      .filter((_, index) => actions.mock.contexts[index].id === a.tableId)
      .map((call) => call[0]),
  ).toEqual([3, 1]);
  actions.mockRestore();
  const low = views[0].eligible[0];
  views = await states();
  expect(views[0].timeout).toEqual({ seat: 0, action: "returnTribute" });
  views = await states();
  expect(views[0].tribute.exchanges[0].returned).toBe(low);
  expect(views[0].turn).toBe(1);
  expect(views[0].cardsLeft).toEqual([27, 27, 27, 27]);
});
