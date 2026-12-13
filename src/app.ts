import { tunnel } from "./tunnel.js";
import type { Duplex } from "node:stream";
import { VoiceRelay } from "./voice.js";
import { Rooms } from "./rooms.js";
import { Accounts, emailEnabled, siteKey, normalize } from "./accounts.js";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { WebSocketServer, WebSocket } from "ws";
import { Store, Busy } from "./store.js";
import { deck, ranks } from "./rules/cards.js";

const validDeck = (cards: unknown) =>
  Array.isArray(cards) &&
  cards.length === 108 &&
  cards.every((c) => typeof c === "string") &&
  JSON.stringify(cards.toSorted()) === JSON.stringify(deck().sort());
export async function createApp(
  testMode = false,
  label = "",
  store: Store = new Store(),
) {
  await store.init();
  const accounts = new Accounts(store);
  const rooms = new Rooms(store, accounts);
  let stopping = false;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    const json = (status: number, data: unknown = {}) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (stopping || !store.active) {
      res.setHeader("x-guandan-draining", "1");
      return json(503);
    }
    if (path.startsWith("/test/") && !testMode) return json(404);
    try {
      const publicApi =
        /^\/api\/(signup|signup\/confirm|signin|password\/(forgot|reset))$/.test(
          path,
        );
      const protectedApi = path.startsWith("/api/") && !publicApi;
      const user = protectedApi
        ? await accounts.session(req.headers.authorization)
        : undefined;
      if (protectedApi && !user) return json(401);
      if (req.method === "GET") {
        if (/^\/api\/(tables\/|matches\/|invitations$)/.test(path))
          return await rooms.read(path, user, json);
        if (path === "/health") return json(200, await store.health());
        if (/^\/test\/tables\/[^/]+$/.test(path)) {
          const route = await store.route(path.slice(13));
          return route ? json(200, { copy: route.name }) : json(404);
        }
        if (path === "/config")
          return json(200, {
            label,
            email: emailEnabled(),
            siteKey: siteKey(),
          });
        if (path === "/test/emails" && process.env.EMAIL_PROVIDER === "test") {
          const email = normalize(
            new URL(req.url!, "http://localhost").searchParams.get("to"),
          );
          return json(
            200,
            (
              await store.db.query(
                "select message from test_mail where recipient=$1 order by seq",
                [email],
              )
            ).rows.map((r) => r.message),
          );
        }
        if (path.startsWith("/api/users/")) {
          const profile = (
            await store.db.query(
              'select id as "userId",name as "displayName",rating from players where id=$1',
              [path.slice(11)],
            )
          ).rows[0];
          return profile ? json(200, profile) : json(404);
        }
        if (/^\/fonts\/noto-sans-sc-[a-z0-9-]+\.woff2$/.test(path)) {
          res.setHeader("Content-Type", "font/woff2");
          return res.end(await readFile("dist" + path));
        }
        if (path === "/capture.js") {
          res.setHeader("Content-Type", "text/javascript");
          return res.end(await readFile("dist/web/capture.js"));
        }
        if (path === "/main.js" || path === "/main.css") {
          const data = await readFile("dist" + path);
          res.setHeader(
            "Content-Type",
            path.endsWith("js") ? "text/javascript" : "text/css",
          );
          return res.end(data);
        }
        if (
          ["/", "/about", "/signup", "/signin", "/forgot-password"].includes(
            path,
          ) ||
          path.startsWith("/tables/") ||
          path.startsWith("/play/")
        ) {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          return res.end(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Guandan</title><link rel="stylesheet" href="/main.css"></head><body><div id="root"></div><script src="/main.js"></script></body></html>',
          );
        }
      }
      if (req.method !== "POST") return json(404);
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 32000) return json(413);
      }
      const data = JSON.parse(body || "{}");
      if (publicApi) return await accounts.handle(path.slice(5), data, json);
      if (path.startsWith("/api/tables"))
        return await rooms.write(
          path,
          user,
          data,
          (req.headers["x-forwarded-proto"] === "https" ? "https" : "http") +
            "://" +
            req.headers.host,
          json,
        );
      if (path === "/api/practice") {
        const t = await store.create(
          {
            seats: [{ userId: user.id }, "bot", "bot", "bot"],
            displayName: user.name,
          },
          false,
        );

        return json(201, { tableId: t.id, seatToken: t.tokens[0] });
      }
      if (path === "/test/tables") {
        const {
          seats,
          levels,
          deck,
          firstLeader,
          levelTeam,
          clockSeconds,
          botDelayMs,
        } = data;
        if (
          !Array.isArray(seats) ||
          seats.length !== 4 ||
          !seats.every(
            (s) =>
              ["open", "bot", "model"].includes(s) ||
              typeof s?.userId === "string",
          ) ||
          (levels !== undefined &&
            (!Array.isArray(levels) ||
              levels.length !== 2 ||
              !levels.every((l) => ranks.includes(l)))) ||
          (deck !== undefined && !validDeck(deck)) ||
          ![undefined, 0, 1, 2, 3].includes(firstLeader) ||
          ![undefined, 0, 1].includes(levelTeam) ||
          (clockSeconds !== undefined &&
            (!Number.isFinite(clockSeconds) || clockSeconds <= 0)) ||
          (botDelayMs !== undefined &&
            (!Number.isFinite(botDelayMs) || botDelayMs < 0))
        )
          return json(400);
        const ids = seats.filter((s) => s.userId).map((s) => s.userId);
        if (
          ids.length &&
          (
            await store.db.query("select id from players where id=any($1)", [
              ids,
            ])
          ).rowCount !== ids.length
        )
          return json(400);
        const t = await store.create(data, true);

        return json(201, {
          tableId: t.id,
          matchId: t.matchId,
          seatTokens: t.tokens,
        });
      }
      const match = path.match(/^\/test\/tables\/([^/]+)\/(deck|start)$/);
      if (!match) return json(404);
      const owner = await store.route(match[1]);
      if (owner && !owner.local) {
        if (!owner.address || req.headers["x-guandan-forward"])
          return json(503);
        const result = await fetch("http://" + owner.address + path, {
          method: "POST",
          body,
          headers: { "x-guandan-forward": "1" },
          signal: AbortSignal.timeout(3000),
        });
        return json(result.status, await result.json());
      }
      const t = await store.local(match[1]);
      if (!t?.manual) return json(404);
      if (match![2] === "start") return json((await t.start()) ? 200 : 409);
      if (!validDeck(data.deck)) return json(400);
      await t.setDeck(data.deck);
      json(200);
    } catch (e) {
      if (e instanceof Busy)
        return json(503, {
          error: "busy",
          message: "All servers are busy. Please try again shortly.",
        });
      return json(400);
    }
  });
  const voice = new VoiceRelay(store);
  const ws = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const tunnels = new Map<Duplex, string>();
  store.onLost = () => {
    for (const socket of ws.clients) socket.terminate();
    for (const client of tunnels.keys()) client.destroy();
  };
  server.on("upgrade", async (req, client, head) => {
    client.on("error", () => client.destroy());
    try {
      if (stopping || !store.active) return client.destroy();
      const url = new URL(req.url!, "http://localhost");
      const owner =
        url.pathname === "/voice"
          ? await store.route(url.searchParams.get("id") ?? "")
          : await store.route("", url.searchParams.get("token") ?? "");
      if (owner && !owner.local) {
        if (!owner.address || req.headers["x-guandan-forward"])
          return client.destroy();
        req.headers["x-guandan-forward"] = "1";
        tunnels.set(client, owner.owner);
        client.once("close", () => tunnels.delete(client));
        return tunnel(owner.address, req, client, head);
      }
      if (owner) await store.local(owner.id);
      if (stopping || !store.active || client.destroyed)
        return client.destroy();
      ws.handleUpgrade(req, client, head, (socket) =>
        ws.emit("connection", socket, req),
      );
    } catch {
      client.destroy();
    }
  });
  store.onMembers = (ids) => {
    for (const [client, id] of tunnels) if (!ids.has(id)) client.destroy();
  };
  const sockets = new Map<string, WebSocket>();
  ws.on("connection", (socket, req) => {
    socket.on("error", () => socket.terminate());
    if (stopping) return socket.terminate();
    let lastPong = Date.now();
    socket.on("pong", () => (lastPong = Date.now()));
    const heartbeat = setInterval(() => {
      if (Date.now() - lastPong >= 60000) socket.terminate();
      else socket.ping();
    }, 15000);
    socket.on("close", () => clearInterval(heartbeat));
    const url = new URL(req.url!, "http://localhost");
    const token = url.searchParams.get("token") ?? "";
    if (url.pathname === "/voice") {
      void voice
        .join(socket, url.searchParams.get("id") ?? "", token)
        .catch(() => socket.terminate());
      return;
    }
    if (url.pathname !== "/ws") return socket.close(4003);
    const found = store.findSeat(token);
    if (!found) return socket.close(4003);
    const [t, seat] = found;
    sockets.get(token)?.close(4001);
    sockets.set(token, socket);
    const send = (data: unknown) => {
      if (!store.active || socket.bufferedAmount > 256 * 1024)
        return socket.terminate();
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify(data));
    };
    t.listeners.set(seat, send);
    send(t.view(seat));
    socket.on("close", () => {
      if (sockets.get(token) === socket) {
        sockets.delete(token);
        t.listeners.delete(seat);
      }
    });
    socket.on("message", async (raw) => {
      if (!store.active || sockets.get(token) !== socket) return;
      let action: unknown;
      try {
        action = JSON.parse(raw.toString());
      } catch {
        action = null;
      }
      const code = await t.receive(seat, action);
      if (code) send({ type: "error", code, message: code });
    });
  });
  return Object.assign(server, {
    async shutdown(drainMs = 0) {
      stopping = true;
      store.onLost();
      await store.stop();
      if (drainMs) await new Promise((resolve) => setTimeout(resolve, drainMs));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}
