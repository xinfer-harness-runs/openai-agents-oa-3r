import { Load } from "./load.js";
import { hostname } from "node:os";
import pg from "pg";
import { Table, type Settings, type Snapshot } from "./table.js";

export class Store {
  readonly load = new Load();
  readonly copy = process.env.COPY_NAME || hostname();
  private sample = setInterval(() => this.load.sample(), 500).unref();
  health() {
    return {
      ok: true,
      copy: this.copy,
      cpu: this.load.cpu,
      memory: this.load.memory,
      tables: this.tables.size,
    };
  }
  readonly db: pg.Pool;
  private tables = new Map<string, Table>();
  private seats = new Map<string, [Table, number]>();
  constructor(url = process.env.DATABASE_URL) {
    if (!url) throw Error("DATABASE_URL is required");
    this.db = new pg.Pool({ connectionString: url, max: 10 });
  }
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>) {
    const client = await this.db.connect();
    try {
      await client.query("begin");
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }
  async init() {
    await this.db.query(
      `create table if not exists games(id text primary key, snapshot jsonb not null);
 create table if not exists players(
 id text primary key,email text unique not null,password text not null,name text not null,
 confirmed boolean not null,rating integer not null default 1500,
 signup_code text,signup_until timestamptz,signup_tries integer default 0,
 reset_code text,reset_until timestamptz,reset_tries integer default 0);
 create table if not exists sessions(token text primary key,player text references players(id));
 create table if not exists rooms(id text primary key,creator text references players(id),seats jsonb not null,started boolean default false);
 alter table rooms add column if not exists voice boolean not null default false;
 create table if not exists invitations(seq bigserial primary key,room text references rooms(id),guest text references players(id),sent timestamptz);
 create unique index if not exists match_ids on games((snapshot->>'matchId'))`,
    );
    const { rows } = await this.db.query("select snapshot from games");
    for (const { snapshot } of rows) this.attach(snapshot);
  }
  async match(matchId: string) {
    const snapshot: Snapshot = (
      await this.db.query(
        "select snapshot from games where snapshot->>'matchId'=$1",
        [matchId],
      )
    ).rows[0]?.snapshot;
    if (!snapshot) return;
    const seats = snapshot.settings.seats.map((s) =>
      typeof s === "string"
        ? { kind: s, userId: null }
        : { kind: "user", userId: s.userId },
    );
    const winner = snapshot.game.state.winner;
    return {
      matchId,
      tableId: snapshot.id,
      seats,
      winner,
      status: winner === null ? "playing" : "finished",
      rated: seats.every((s) => s.userId),
      ratingChanges: snapshot.ratingChanges ?? [],
    };
  }
  private async finish(next: Snapshot, winner: number, ids: string[]) {
    await this.transaction(async (db) => {
      const { rows } = await db.query(
        "select id,rating from players where id=any($1) order by id for update",
        [ids],
      );
      const ratings = ids.map((id) => rows.find((r) => r.id === id)!.rating);
      const average = (team: number) => (ratings[team] + ratings[team + 2]) / 2;
      const expected =
        1 / (1 + 10 ** ((average(1 - winner) - average(winner)) / 400));
      const delta = Math.round(32 * (1 - expected));
      next.ratingChanges = ids.map((userId, i) => ({
        userId,
        before: ratings[i],
        after: ratings[i] + (i % 2 === winner ? delta : -delta),
      }));
      for (const change of next.ratingChanges)
        await db.query("update players set rating=$2 where id=$1", [
          change.userId,
          change.after,
        ]);
      await db.query("update games set snapshot=$2 where id=$1", [
        next.id,
        next,
      ]);
    });
  }
  attach(snapshot: Snapshot) {
    const table = new Table(snapshot, async (next) => {
      const winner = next.game.state.winner;
      const ids = next.settings.seats.flatMap((s) =>
        typeof s === "string" ? [] : [s.userId],
      );
      if (winner !== null && ids.length === 4 && !next.ratingChanges)
        return this.finish(next, winner, ids);
      await this.db.query("update games set snapshot=$2 where id=$1", [
        next.id,
        next,
      ]);
    });
    this.tables.set(table.id, table);
    table.tokens.forEach((token, i) => {
      if (token) this.seats.set(token, [table, i]);
    });
    table.resume();
    return table;
  }
  async create(settings: Settings, manual: boolean) {
    const s = Table.initial(settings, manual);
    await this.db.query("insert into games values($1,$2)", [s.id, s]);
    return this.attach(s);
  }
  get(id: string) {
    return this.tables.get(id);
  }
  findSeat(token: string) {
    return this.seats.get(token);
  }
  async stop() {
    clearInterval(this.sample);
    await Promise.all([...this.tables.values()].map((t) => t.stop()));
    await this.db.end();
  }
}
