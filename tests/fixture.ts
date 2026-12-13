import { afterAll, beforeAll } from "vitest";
import { createApp } from "../src/app";
import { once } from "node:events";
export let base: string;
import { Store } from "../src/store";
import pg from "pg";
const url = new URL(process.env.DATABASE_URL!);
const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
const admin = new pg.Client({ connectionString: url.href });
url.searchParams.set("options", "-c search_path=" + schema);
export const database = url.href;
let app: Awaited<ReturnType<typeof createApp>>;
beforeAll(async () => {
  await admin.connect();
  await admin.query("create schema " + schema);
  await restart();
});
export async function restart() {
  await app?.shutdown();
  const store = new Store(url.href);
  app = await createApp(true, "OA-2", store);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  await store.advertise(app.address().port);
  base = "http://127.0.0.1:" + app.address().port;
}
afterAll(async () => {
  await app?.shutdown();
  await admin.query("drop schema " + schema + " cascade");
  await admin.end();
});
export async function post(path: string, data = {}) {
  const res = await fetch(base + path, {
    method: "POST",
    body: JSON.stringify(data),
  });
  if (!res.ok) throw Error(String(res.status));
  return res.json();
}
export const table = (options = {}) =>
  post("/test/tables", {
    seats: Array(4).fill("open"),
    firstLeader: 0,
    ...options,
  });
export const start = (id: string) => post("/test/tables/" + id + "/start");

import { WebSocket } from "ws";
import { afterEach } from "vitest";
const clients: WebSocket[] = [];
afterEach(() => clients.splice(0).forEach((c) => c.close()));
export function connect(token: string) {
  const socket = new WebSocket(
    base.replace("http", "ws") + "/ws?token=" + token,
  );
  clients.push(socket);
  const events: any[] = [];
  let notify: () => void;
  socket.on("message", (m) => {
    events.push(JSON.parse(m.toString()));
    notify?.();
  });
  return {
    socket,
    send: (data: any) =>
      socket.send(typeof data === "string" ? data : JSON.stringify(data)),
    async get() {
      if (!events.length) await new Promise<void>((r) => (notify = r));
      return events.shift();
    },
  };
}

export async function api(
  path: string,
  body?: object,
  token = "",
  status = 200,
) {
  const res = await fetch(base + "/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token },
    body: JSON.stringify(body),
  });
  if (res.status !== status)
    throw Error(path + " expected " + status + " received " + res.status);
  return res.json();
}
export function credentials(displayName = "Jo") {
  return {
    email: crypto.randomUUID() + "@example.org",
    password: "password1",
    displayName,
  };
}
export async function account(name?: string) {
  const data = credentials(name);
  await api("signup", data, "", 201);
  return { ...data, ...(await api("signin", data)) };
}
export async function mail(email: string) {
  return (
    await fetch(base + "/test/emails?to=" + encodeURIComponent(email))
  ).json();
}
