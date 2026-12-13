import { test, expect } from "vitest";
import { database, table } from "../fixture";
import { Store } from "../../src/store";

test("a frozen transaction cannot pin a table past lease expiry", async () => {
  const t = await table();
  const peer = new Store(database);
  const acquired = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const paused = peer
    .transaction(async (db) => {
      await db.query("select id from ownership where id=$1 for share", [
        t.tableId,
      ]);
      acquired.resolve();
      await resume.promise;
    })
    .then(
      () => true,
      () => false,
    );
  try {
    await acquired.promise;
    await peer.transaction(async (db) => {
      await db.query("set local lock_timeout='4s'");
      await db.query("select id from ownership where id=$1 for update", [
        t.tableId,
      ]);
    });
    resume.resolve();
    expect(await paused).toBe(false);
  } finally {
    resume.resolve();
    await paused;
    await peer.db.end();
  }
}, 8000);
