import { Load } from "./load.js";
import { hostname } from "node:os";
import pg from "pg";
import { Table, type Settings, type Snapshot } from "./table.js";

export class Busy extends Error {}
export class Store {
  readonly load = new Load();
  private generation = crypto.randomUUID();
  private validUntil = 0;
  private sample?: NodeJS.Timeout;
  private running?: Promise<void>;
  onMembers = (ids: Set<string>) => {};
  onLost = () => {};
  get active() {
    return performance.now() < this.validUntil;
  }

  async health() {
    const tables = Number(
      (
        await this.db.query("select count(*) from ownership where owner=$1", [
          this.generation,
        ])
      ).rows[0].count,
    );
    return {
      ok: true,
      copy: this.copy,
      cpu: this.load.cpu,
      memory: this.load.memory,
      tables,
    };
  }
  readonly db: pg.Pool;
  private tables = new Map<string, Table>();
  private seats = new Map<string, [Table, number]>();
  constructor(
    url = process.env.DATABASE_URL,
    readonly copy = process.env.COPY_NAME || hostname(),
    public address = process.env.COPY_ADDRESS ||
      "127.0.0.1:" + (process.env.PORT || 3000),
  ) {
    if (!url) throw Error("DATABASE_URL is required");
    this.db = new pg.Pool({ connectionString: url, max: 10 });
  }
  async advertise(port: number) {
    this.address = "127.0.0.1:" + port;
    await this.db.query("update copies set address=$2 where instance=$1", [
      this.generation,
      this.address,
    ]);
  }
  async transaction<T>(
    fn: (client: pg.PoolClient) => Promise<T>,
    allowMail = false,
  ) {
    const client = await this.db.connect();
    // A suspended process must release transaction locks before takeover.
    let failed = false;
    const disconnected = () => {
      failed = true;
    };
    client.on("error", disconnected);
    try {
      await client.query(
        allowMail
          ? "begin"
          : "begin; set local idle_in_transaction_session_timeout='2500ms'",
      );
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (error) {
      if (!failed) await client.query("rollback").catch(disconnected);
      throw error;
    } finally {
      client.off("error", disconnected);
      client.release(failed);
    }
  }
  async init() {
    await this.transaction(async (db) => {
      await db.query("select pg_advisory_xact_lock(51001)");
      await db.query(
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
 create unique index if not exists match_ids on games((snapshot->>'matchId'));
 create table if not exists test_mail(seq bigserial primary key, recipient text,message jsonb);
 create table if not exists copies(instance text primary key,name text,address text,cpu float,memory float,expires timestamptz);
 create table if not exists ownership(id text primary key,owner text,tokens text[]);
 create index if not exists seat_lookup on ownership using gin(tokens);
 create index if not exists by_owner on ownership(owner);
 insert into ownership(id,tokens) select id,array(select jsonb_array_elements_text(snapshot->'tokens')) from games on conflict do nothing;
 insert into ownership(id) select id from rooms on conflict do nothing`,
      );
      // A process restarted on the same endpoint supersedes its previous incarnation.
      await db.query(
        "update copies set expires=now() where name=$1 and address=$2",
        [this.copy, this.address],
      );
    });
    await this.tick();
    this.sample = setInterval(() => {
      if (this.running) return;
      this.load.sample();
      this.running = this.tick()
        .catch(console.error)
        .finally(() => {
          this.running = undefined;
        });
    }, 500).unref();
  }
  private async tick() {
    if (!this.active && this.validUntil) {
      this.onLost();
      for (const table of this.tables.values()) void table.stop();
      this.tables.clear();
      this.seats.clear();
      this.generation = crypto.randomUUID();
    }
    const start = performance.now();
    const members = await this.transaction(async (db) => {
      await db.query("select pg_advisory_xact_lock(51002)");
      await db.query("delete from copies where expires<=clock_timestamp()");
      await db.query(
        `insert into copies values($1,$2,$3,$4,$5,clock_timestamp()+interval '5 seconds')
      on conflict(instance) do update set cpu=excluded.cpu,memory=excluded.memory,expires=excluded.expires`,
        [
          this.generation,
          this.copy,
          this.address,
          this.load.cpu,
          this.load.memory,
        ],
      );
      await db.query(
        `update ownership o set owner=$1 where not exists(select 1 from copies where instance=o.owner)`,
        [this.generation],
      );
      return (await db.query("select instance from copies")).rows;
    });
    this.onMembers(new Set(members.map((r) => r.instance)));
    this.validUntil = start + 4800;
    const { rows } = await this.db.query(
      `select snapshot from games join ownership using(id)
      where owner=$1 and not(id=any($2::text[]))`,
      [this.generation, [...this.tables.keys()]],
    );
    for (const { snapshot } of rows) this.attach(snapshot);
  }
  async reserve(db: pg.PoolClient, id: string, tokens: (string | null)[] = []) {
    await db.query("select pg_advisory_xact_lock(51002)");
    const placed = await db.query(
      `insert into ownership(id,owner,tokens)
      select $1,instance,$2 from copies left join ownership on owner=instance
      where expires>clock_timestamp() and cpu<=0.8 and memory<=0.8
      group by instance order by count(id),instance limit 1 returning owner`,
      [id, tokens],
    );
    if (!placed.rowCount) throw new Busy();
    return placed.rows[0].owner === this.generation;
  }
  async route(id: string, token?: string) {
    const { rows } = await this.db.query(
      `select id,owner,name,address from ownership
     left join copies on owner=instance where ${token === undefined ? "id=$1" : "tokens @> array[$1]::text[]"}`,
      [token ?? id],
    );
    const row = rows[0];
    if (!row) return;
    return { ...row, local: row.owner === this.generation };
  }
  async local(id: string) {
    if (this.tables.has(id)) return this.tables.get(id);
    const { rows } = await this.db.query(
      "select snapshot from games join ownership using(id) where id=$1 and owner=$2",
      [id, this.generation],
    );
    if (rows.length) return this.attach(rows[0].snapshot);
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
  private async finish(
    db: pg.PoolClient,
    next: Snapshot,
    winner: number,
    ids: string[],
  ) {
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
  }
  private attach(snapshot: Snapshot) {
    const existing = this.tables.get(snapshot.id);
    if (existing) return existing;
    const owner = this.generation;
    const table = new Table(snapshot, async (next) => {
      if (!this.active || owner !== this.generation) return false;
      return this.transaction(async (db) => {
        // Keep the ownership row locked through rating settlement and snapshot commit.
        const lock = await db.query(
          `select 1 from ownership join copies on instance=owner
       where id=$1 and owner=$2 and expires>clock_timestamp() for share of ownership`,
          [next.id, owner],
        );
        if (!lock.rowCount) return false;
        const winner = next.game.state.winner;
        const ids = next.settings.seats.flatMap((s) =>
          typeof s === "string" ? [] : [s.userId],
        );
        if (winner !== null && ids.length === 4 && !next.ratingChanges)
          await this.finish(db, next, winner, ids);
        await db.query("update games set snapshot=$2 where id=$1", [
          next.id,
          next,
        ]);
        return true;
      }).catch((error) => {
        if (!this.active || owner !== this.generation) return false;
        throw error;
      });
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
    const local = await this.transaction(async (db) => {
      const here = await this.reserve(db, s.id, s.tokens);
      await db.query("insert into games values($1,$2)", [s.id, s]);
      return here;
    });
    if (local) this.attach(s);
    return s;
  }
  findSeat(token: string) {
    return this.seats.get(token);
  }
  async stop() {
    clearInterval(this.sample);
    await this.running;
    await Promise.all([...this.tables.values()].map((t) => t.stop()));
    await this.db.query("delete from copies where instance=$1", [
      this.generation,
    ]);
    await this.db.end();
  }
}
