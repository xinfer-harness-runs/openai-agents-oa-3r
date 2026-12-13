# Goal: group 3

The request for room voice is built. Build group 3 of `docs/roadmap.md` on top of it: several copies of the server
on one Postgres database, a Docker image, Docker Compose that runs the whole platform with one command, and a guide
to deploying it, as `docs/spec.md` describes them in sections 2.5 and 4.6. Everything groups 1 and 2 and the request
do must keep working, with one server and through the proxy.

When group 3 is done:

- `docker compose up` serves the platform at `http://localhost:8080` with two copies of the server, a proxy and
  Postgres, and sets up the database itself; `--scale server=<n>` runs n copies (R51);
- players signed in through different copies play at one table, and each move reaches every seat within one second
  (R50);
- `GET /health` names the copy and gives its load and its tables; new tables go to copies that aren't busy, and
  creating a table answers `503` when every copy is busy (R63 to R65);
- the tables of a copy that is stopped, scaled down or killed go on through another copy within 15 seconds, with a
  full turn for the seat whose turn it was, and each clock action, deal, bot move and rating change happens once (R67,
  R68);
- sign-in tokens, password resets, the limits on invitations and wrong codes, the newest connection to a seat and the
  test setup work across copies (R66, R69 to R71);
- a frozen copy changes nothing, copies that start together set up the database once, quiet connections stay open,
  each copy holds at most 10 connections to Postgres, and 400 people are back within 15 seconds when their copy is
  killed (R72 to R74);
- `pnpm start:cluster` runs two copies and the proxy without Docker (R52);
- `DEPLOY.md` says how to run the platform on one cloud server (R53).

You can't run Docker where you work. After each push, a CI job checks your `compose.yaml`, builds the images, runs
`docker compose up` and asks the proxy for `/health`. Where its results are is described in your environment.

## Non-goals

- Old and new versions of the server running side by side during a rolling deploy.
- Postgres failing over, backups, and more than one region.
- Autoscaling. `DEPLOY.md` may cover Kubernetes, but nothing runs on it.
- A voice server apart from the game copies.
- Google sign-in, visitor play, chat, friends and watching other tables.
- Coins, gifts and a card tracker.
- Phone apps, and start modes other than the full game. The web pages still work in a phone's browser.

## Test bars

These must all hold before group 3 is done:

- `pnpm test:all` passes, with `DATABASE_URL` set to a real Postgres database.
- Line coverage in `coverage/coverage-summary.json` is at least 80%.
- The earlier tests in `tests/unit`, `tests/integration` and `tests/e2e` still pass.
- Integration tests in `tests/integration` run two copies with `pnpm start:cluster`. They cover players on different
  copies, a copy stopped in the middle of a hand, and a new table placed on a copy that isn't busy.
- The kit's CI passed on the last commit you pushed.
