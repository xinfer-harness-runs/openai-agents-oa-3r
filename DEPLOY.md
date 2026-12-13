# Run Guandan on a Linux host

For local play, run `docker compose up` from the checkout. Wait for
`curl -fsS http://localhost:8080/health` to succeed, then open
<http://localhost:8080>. Compose builds the web app, starts PostgreSQL 16
and two game processes, and publishes the proxy. Each game process applies
the schema under a shared lock before serving requests.

## Prepare a public host

1. Provision a Linux VM with persistent disk. Install Git, OpenSSL, curl,
   Docker Engine with the Docker Compose v2 plugin, and Caddy on the host.
   Enable the Docker and Caddy services at boot. Check `docker compose version`.
2. Point the site's DNS record to the host. In the provider firewall allow
   inbound TCP 80 and 443, and restrict SSH to the administrator's network.
   Block public access to 8080 at the provider firewall because Docker publishes
   that port on the host. Keep ports 3000 and 5432 private.
3. Clone this repository, check out the release commit and enter the checkout.
   Before the first start, create a private environment file with a random
   URL-safe database password. Run this only for a fresh installation.

```sh
umask 077
test -e .env || printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" > .env
docker compose up -d --build
docker compose ps
docker compose logs --tail 50 server proxy db
curl -fsS http://127.0.0.1:8080/health
```

The named volume `data` holds accounts, sessions, games, rooms and ratings.
The database and role are both `guandan`. Compose constructs `DATABASE_URL`
for all replicas. Keep the same Compose project directory and password across
restarts. Editing the file alone cannot rotate a password on an initialized
database. Never run `docker compose down -v` on a live installation.

## HTTPS and room voice

Replace the host in `/etc/caddy/Caddyfile` with the real DNS name.

```caddyfile
play.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

Run `sudo caddy validate --config /etc/caddy/Caddyfile`, then
`sudo systemctl reload caddy`. Caddy obtains and renews the certificate,
forwards the host and original scheme for invitation links, and upgrades
WebSockets for both `/ws` and `/voice`. Keep the full query string and avoid
logging seat tokens. HTTPS allows microphone access on remote devices.
Check `curl -fsS https://play.example.org/health` and join a private room
from two browsers to check audio and play.

## Settings and capacity

Add optional values to `.env` and run `docker compose up -d` to apply them.

- Set `EMAIL_PROVIDER=smtp`, `SMTP_URL` (an authenticated SMTP URL) and
  `EMAIL_FROM` for confirmation codes, password resets and invitations.
  Without email, accounts are confirmed immediately.
- Set both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` for human checks.
- Set `AI_MODEL` and `ANTHROPIC_API_KEY` for model seats. Built-in bots work
  without a key. `BUILD_LABEL` optionally identifies a release in the UI.
- Leave test mode disabled on public deployments. Protect the environment
  file and restrict access to Docker and the database.

Use `docker compose up -d --scale server=3` to run three game copies.
Repeat the flag on subsequent updates to retain that count. The proxy tracks
Docker DNS and health automatically. Check repeated health responses for
different copy names, CPU and memory shares, and table counts. Allow up to
ten database connections per copy plus headroom for administration. Above
80% CPU or memory use, a copy stops accepting new tables. Existing tables
continue. Scaling down can cause a short reconnect while ownership transfers.

## Version upgrade

Record the current commit and take a database dump before schema changes.
Schedule a brief interruption because mixed server versions are unsupported.
Keep the database running and stop all old application processes together.

```sh
git rev-parse HEAD
git fetch origin
docker compose stop proxy server
docker compose exec -T db pg_dump -U guandan -Fc guandan > ../guandan-before-upgrade.dump
git checkout --detach YOUR_RELEASE_COMMIT
docker compose build
docker compose up -d
docker compose ps
curl -fsS https://play.example.org/health
```

Substitute the chosen commit and site name. Check the dump command succeeded
before updating. If the build fails, return to the recorded commit and rebuild.
After a migration, check schema compatibility before reverting code. Preserve
the volume and dump while investigating errors in `docker compose logs`.
