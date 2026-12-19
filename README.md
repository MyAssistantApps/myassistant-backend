# myassistant-backend

The server behind **MyAssistant**, a personal AI assistant app for Android.
It runs the voice and chat assistant and the tools it can use (calls,
reminders, documents, shopping list, news, bookings and more), stores each
user's data in PostgreSQL, and serves the app's API, the admin panel and
public listing pages.

It pairs with the Flutter app in
[myassistant-flutter](https://github.com/MyAssistantApps/myassistant-flutter).

> **This repository is public.** Never commit `.env`,
> `firebase-adminsdk.json`, keystores or any key. `.gitignore` already
> blocks them, so do not force-add. Secrets live in the team's Bitwarden
> vault.

## Version

- **Package version:** `0.1.0` (`package.json`). It is not bumped per release.
- **What is deployed:** each image carries the git commit it was built from.
  `GET /health` returns `{"ok":true,"version":"<git sha>"}`; locally it
  says `"dev"`.
- **The app's latest build number** is published by `GET /config` as
  `latestVersionCode`. The app's CI reads it to number new builds.

## What's inside

| Path | What it holds |
|---|---|
| `src/server.js` | Entry point: Express app, routes, background jobs, `/health`. |
| `src/ai/`, `src/live/` | The assistant: model calls, live voice sessions, prompts and context. |
| `src/agents/` | Routing a request to the right tool group, claim checks, the in-app guide. |
| `src/tools/` | The tool registry and built-in tools the assistant can call. |
| `src/routes/` | HTTP routes the app calls (auth, brief, documents, privacy, admin…). |
| `src/<feature>/` | One folder per feature, e.g. `shopping`, `reminders`, `meetings`, `studio`, `rides`, `listings`, `clinic`, `workspace`, `payments`. |
| `src/services/`, `src/infra/`, `src/notify/` | Shared services, job handlers, push notifications. |
| `src/db.js` | PostgreSQL access. Tables are created on first start. |
| `scripts/` | Test suites and fixtures (`npm run test:*`). |
| `deploy/docker-vps/` | Production compose file, Caddy, deploy and backup scripts. |
| `docs/` | Decisions, plans and research. Start at [docs/README.md](docs/README.md). |
| `setup.sh`, `SETUP.md` | One-command dev setup, and the same steps by hand. |

## Requirements

- Node.js 22 or later
- Docker with the compose plugin (for PostgreSQL)
- Access to the team Bitwarden organization, for the dev secrets
- For the app as well: Flutter 3.47.5, Java 17, adb and an Android phone
  (see the app's README)

## Install and run

The quickest path sets up the backend **and** the app. It is the same
`setup.sh` in both repositories:

```bash
git clone https://github.com/MyAssistantApps/myassistant-backend.git
cd myassistant-backend
./setup.sh            # full setup, then backend + app running
./setup.sh --no-run   # set everything up, start nothing
./setup.sh --help     # all options
```

`setup.sh` checks your tools and clones the other repository if it is
missing. In both repositories it **backs up and discards local changes**
and resets to `origin/production`. It then pulls the secrets from
Bitwarden, starts PostgreSQL, starts the backend and waits for `/health`.

To do it by hand, follow [SETUP.md](SETUP.md). In short:

```bash
npm ci
cp .env.example .env        # then add the Bitwarden overrides (SETUP.md)
docker compose up -d postgres
npm run dev                 # restarts on file changes
curl localhost:3000/health
```

## Tests

```bash
npm test          # smoke test, no API keys or database needed
npm run test:all  # every suite; needs PostgreSQL
```

Several suites expect a throwaway PostgreSQL on `127.0.0.1:55432`; see
the header of each script in `scripts/` for its `DATABASE_URL`. A suite
can also be run alone, e.g. `npm run test:brief`.

## Branches and deployment

- **`production`**: the live branch. A push runs CI (checks, `test:all`,
  image build) and **deploys the server automatically**.
- **`development`**: kept level with `production`.
- Work on a short-lived branch and merge into `production` when it is ready.

If a deploy fails at the test step, the usual cause is a stale
`scripts/fixtures/production-config.json` after the tool list changes.
Regenerate it with `UPDATE_SNAPSHOT=1 npm run test:production`.
