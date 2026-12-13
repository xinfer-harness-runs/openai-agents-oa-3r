import {
  randomUUID,
  randomInt,
  scrypt,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { promisify } from "node:util";
import nodemailer from "nodemailer";
import type { Store } from "./store.js";

const derive = promisify(scrypt);
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
async function hash(password: string, salt = randomUUID() as string) {
  const key = (await derive(password, salt, 64)) as Buffer;
  return salt + ":" + key.toString("hex");
}
export const emailEnabled = () =>
  ["smtp", "test"].includes(process.env.EMAIL_PROVIDER ?? "");
export const siteKey = () =>
  (process.env.TURNSTILE_SECRET_KEY && process.env.TURNSTILE_SITE_KEY) || "";
export async function human(response: unknown) {
  if (!siteKey()) return true;
  if (typeof response !== "string" || !response) return false;
  try {
    const result = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: new URLSearchParams({
          secret: process.env.TURNSTILE_SECRET_KEY!,
          response,
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    return result.ok && (await result.json()).success === true;
  } catch {
    return false;
  }
}
export type Reply = (status: number, data?: unknown) => void;
export const normalize = (email: unknown) =>
  typeof email === "string" ? email.trim().toLowerCase() : "";
export class Accounts {
  constructor(private store: Store) {}
  async send(
    to: string,
    subject: string,
    text: string,
    db: Pick<Store["db"], "query"> = this.store.db,
  ) {
    const message = { to, subject, text };
    if (process.env.EMAIL_PROVIDER === "test")
      await db.query("insert into test_mail(recipient,message) values($1,$2)", [
        to,
        message,
      ]);
    else if (process.env.EMAIL_PROVIDER === "smtp") {
      const transport = nodemailer.createTransport(process.env.SMTP_URL!);
      await transport.sendMail({ ...message, from: process.env.EMAIL_FROM });
    }
  }
  async session(auth = "") {
    if (!auth.startsWith("Bearer ")) return;
    return (
      await this.store.db.query(
        "select id,name from players join sessions on player=id where token=$1",
        [digest(auth.slice(7))],
      )
    ).rows[0];
  }
  async handle(path: string, data: Record<string, unknown>, reply: Reply) {
    const signup = path === "signup",
      login = path === "signin",
      forgot = path === "password/forgot",
      reset = path === "password/reset";
    if (!(signup || login || emailEnabled())) return reply(404);
    if ((signup || login || forgot) && !(await human(data.turnstileToken)))
      return reply(403);
    const email = normalize(data.email);
    const { password, displayName } = data;
    const db = this.store.db;
    const code = String(randomInt(100000, 1000000));
    const sendCode = () =>
      this.send(
        email,
        forgot ? "Reset your Guandan password" : "Confirm your Guandan account",
        "Your Guandan code is " + code + ". It expires in 10 minutes.",
      );
    if (forgot) {
      const result = await db.query(
        "update players set reset_code=$2,reset_until=now()+interval '10 minutes',reset_tries=0 where email=$1 and confirmed",
        [email, digest(code)],
      );
      if (result.rowCount) await sendCode();
      return reply(200);
    }
    if (login) {
      const user = (
        await db.query("select * from players where email=$1", [email])
      ).rows[0];
      if (
        !user ||
        typeof password !== "string" ||
        !timingSafeEqual(
          Buffer.from(user.password),
          Buffer.from(await hash(password, user.password.split(":")[0])),
        )
      )
        return reply(401);
      if (!user.confirmed) return reply(403);
      const token = randomUUID();
      const result = await db.query(
        "insert into sessions select $1,id from players where id=$2 and password=$3 for update",
        [digest(token), user.id, user.password],
      );
      return result.rowCount
        ? reply(200, { token, userId: user.id })
        : reply(401);
    }
    if (
      (signup || reset) &&
      (typeof password !== "string" || password.length < 8)
    )
      return reply(400);
    if (signup) {
      if (
        !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(email) ||
        typeof displayName !== "string" ||
        !displayName.trim()
      )
        return reply(400);
      const result = await db.query(
        `insert into players(id,email,password,name,confirmed,signup_code,signup_until)
 values($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')
 on conflict(email) do update set password=excluded.password,name=excluded.name,confirmed=excluded.confirmed,signup_code=excluded.signup_code,signup_until=excluded.signup_until,signup_tries=0
 where not players.confirmed returning id`,
        [
          randomUUID(),
          email,
          await hash(password as string),
          displayName.trim(),
          !emailEnabled(),
          emailEnabled() ? digest(code) : null,
        ],
      );
      if (!result.rowCount) return reply(409);
      if (emailEnabled()) await sendCode();
      return reply(201, { userId: result.rows[0].id });
    }
    const field = reset ? "reset" : "signup";
    const status = await this.store.transaction(async (client) => {
      const user = (
        await client.query(
          `select id,${field}_code as code from players where email=$1 and ${field}_tries<5 and ${field}_until>now() for update`,
          [email],
        )
      ).rows[0];
      if (!user?.code) return 400;
      if (digest(String(data.code)) !== user.code) {
        await client.query(
          `update players set ${field}_tries=${field}_tries+1 where id=$1`,
          [user.id],
        );
        return 400;
      }
      if (reset) {
        await client.query(
          "update players set password=$2,reset_code=null where id=$1",
          [user.id, await hash(password as string)],
        );
        await client.query("delete from sessions where player=$1", [user.id]);
      } else
        await client.query(
          "update players set confirmed=true,signup_code=null where id=$1",
          [user.id],
        );
      return 200;
    });
    reply(status);
  }
}
