import { randomUUID } from "node:crypto";
import {
  Accounts,
  human,
  emailEnabled,
  normalize,
  type Reply,
} from "./accounts.js";
import { Table, type Snapshot } from "./table.js";
import type { Store } from "./store.js";

type Player = { id: string; name: string };
type Seat =
  | { kind: "bot" | "model" }
  | { kind: "user"; userId: string; name: string; token: string }
  | null;
const member = (user: Player) => ({
  kind: "user" as const,
  userId: user.id,
  name: user.name,
  token: randomUUID(),
});
export class Rooms {
  constructor(
    private store: Store,
    private accounts: Accounts,
  ) {}
  async read(path: string, user: Player, reply: Reply) {
    const db = this.store.db;
    if (path === "/api/invitations") {
      const { rows } = await db.query(
        `select room as "tableId",creator as "creatorId",name as "creatorName"
 from invitations join rooms on rooms.id=room join players on players.id=creator
 where guest=$1 and not started group by room,creator,name order by max(seq) desc`,
        [user.id],
      );
      return reply(200, rows);
    }
    if (path.startsWith("/api/matches/")) {
      const match = await this.store.match(path.slice(13));
      return match ? reply(200, match) : reply(404);
    }
    const id = path.slice(12);
    const room = (await db.query("select * from rooms where id=$1", [id]))
      .rows[0];
    if (!room) return reply(404);
    const creator = room.creator === user.id;
    if (
      !creator &&
      !(
        await db.query("select 1 from invitations where room=$1 and guest=$2", [
          id,
          user.id,
        ])
      ).rowCount
    )
      return reply(403);
    const seats: Seat[] = room.seats;
    const own = seats.find((s) => s?.kind === "user" && s.userId === user.id);
    return reply(200, {
      creator,
      started: room.started,
      roomVoice: room.voice,
      seatToken: own?.kind === "user" ? own.token : null,
      seats: seats.map((s) =>
        s?.kind === "user" ? { kind: s.kind, name: s.name } : s,
      ),
    });
  }
  async write(
    path: string,
    user: Player,
    data: Record<string, unknown>,
    origin: string,
    reply: Reply,
  ) {
    if (path === "/api/tables") {
      if (data.private !== true) return reply(400);
      const tableId = randomUUID(),
        host = member(user);
      await this.store.transaction(async (db) => {
        await this.store.reserve(db, tableId);
        await db.query(
          "insert into rooms(id,creator,seats,voice) values($1,$2,$3,$4)",
          [
            tableId,
            user.id,
            JSON.stringify([host, null, null, null]),
            data.roomVoice !== false,
          ],
        );
      });
      return reply(201, { tableId, seat: 0, seatToken: host.token });
    }
    const route = path.match(
      /^\/api\/tables\/([^/]+)\/(invite|join|start|seats\/([0-3])\/ai)$/,
    );
    if (!route) return reply(404);
    const [, id, action, index] = route;
    if (
      action === "invite" &&
      emailEnabled() &&
      !(await human(data.turnstileToken))
    )
      return reply(403);
    let game: Snapshot | undefined;
    const result = await this.store.transaction(
      async (db): Promise<[number, object?]> => {
        const room = (
          await db.query("select * from rooms where id=$1 for update", [id])
        ).rows[0];
        if (!room) return [404];
        const seats: Seat[] = room.seats;
        const save = () =>
          db.query("update rooms set seats=$2 where id=$1", [
            id,
            JSON.stringify(seats),
          ]);
        if (action === "join") {
          const seat = seats.findIndex(
            (s) => s?.kind === "user" && s.userId === user.id,
          );
          const existing = seats[seat];
          if (existing?.kind === "user")
            return [200, { seat, seatToken: existing.token }];
          if (
            !(
              await db.query(
                "select 1 from invitations where room=$1 and guest=$2",
                [id, user.id],
              )
            ).rowCount
          )
            return [403];
          const free = seats.indexOf(null);
          if (free < 0) return [409];
          const player = member(user);
          seats[free] = player;
          await save();
          return [200, { seat: free, seatToken: player.token }];
        }
        if (room.creator !== user.id) return [403];
        if (room.started) return [409];
        if (action === "invite") {
          const email = normalize(data.email);
          const guest = (
            await db.query(
              "select id from players where email=$1 and confirmed",
              [email],
            )
          ).rows[0];
          if (!guest) return [404];
          if (emailEnabled()) {
            await db.query("select id from players where id=$1 for update", [
              user.id,
            ]);
            const recent = await db.query(
              `select 1 from invitations join rooms on rooms.id=room
 where creator=$1 and sent>clock_timestamp()-interval '60 minutes' limit 16`,
              [user.id],
            );
            if (recent.rowCount === 16) return [429];
            await this.accounts.send(
              email,
              "Guandan invitation",
              user.name +
                " invited you to play Guandan. " +
                origin +
                "/tables/" +
                id,
              db,
            );
          }
          await db.query(
            "insert into invitations(room,guest,sent) values($1,$2,case when $3 then clock_timestamp() end)",
            [id, guest.id, emailEnabled()],
          );
          return [200];
        }
        if (action === "start") {
          if (seats.includes(null)) return [409];
          game = Table.initial(
            {
              seats: seats.map((s) =>
                s?.kind === "user" ? { userId: s.userId } : s!.kind,
              ),
              names: seats.map((s) => (s?.kind === "user" ? s.name : null)),
            },
            false,
          );
          game.id = id;
          game.tokens = seats.map((s) => (s?.kind === "user" ? s.token : null));
          await db.query("update rooms set started=true where id=$1", [id]);
          await db.query("update ownership set tokens=$2 where id=$1", [
            id,
            game.tokens,
          ]);
          await db.query("insert into games values($1,$2)", [id, game]);
          return [200, { matchId: game.matchId }];
        }
        if (seats[+index]) return [409];
        if (data.kind !== "bot" && data.kind !== "model") return [400];
        seats[+index] = { kind: data.kind };
        await save();
        return [200];
      },
      action === "invite" && process.env.EMAIL_PROVIDER === "smtp",
    );
    if (game) await this.store.local(id);
    reply(...result);
  }
}
