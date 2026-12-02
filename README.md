# CV Editor

A web app for keeping CVs up to date. Each user has an account, can keep several CVs, and every save creates a
new **version** in PostgreSQL. A version stores both the **content** (what the CV says) and the **design**:
the **layout** (template) and **format** (accent colour, font, text size).

## Run it

Requires Node 18+ and Docker.

```bash
npm install
```

```bash
npm run db:up
```

```bash
npm start
```

Then open http://localhost:8123 and create an account.

- `npm run db:up` starts PostgreSQL 16 in Docker on `127.0.0.1:5433` (data persists in the `cv_pgdata` volume).
- The server creates its tables on start-up (`server/schema.sql`).
- To change the database URL or port, copy `.env.example` to `.env`.
- `npm run dev` restarts the server automatically when server files change.

### Load your existing CV

Your original CV is in `samples/k_burawudi_cv.json` (kept on this computer only: it is git-ignored and left out of the Docker image). After logging in, click **Import JSON**, pick that file,
then **Save version**.

## Use it

- **CV picker** (top bar): switch between your CVs, create a **New** one (blank, or a copy of the current one),
  **Rename** or **Delete** it.
- **Content tab**: name, professional title, contact details, links, education, certifications, skills,
  languages and experience. Use ↑ ↓ to reorder and ✕ to remove.
- **Layout & format tab**: choose the **Modern** or **Classic** (your original) layout, the accent colour,
  the font and base text size.
- **Save version** (or Cmd/Ctrl+S): saves a new version with an optional note. The app records whether the
  content, layout and/or format changed. Until you save, edits are kept as a draft in your browser, so a
  refresh doesn't lose them.
- **History tab**: every version with its change tags and note. **Preview** shows an old version without
  touching your draft; **Restore** loads it into the editor so you can save it as a new version. Old
  versions are never overwritten.
- **Page counter**: the CV is kept to **2 pages maximum**. Text shrinks slightly (down to 82%) if needed;
  if it still doesn't fit, the counter turns red.
- **Download PDF**: opens the print dialog. Choose *Save as PDF*, A4, and turn off *Headers and footers*.
- **Export / Import JSON**: back up or move a CV (content + design) between accounts or computers.

## Deploy with Docker

The `Dockerfile` builds a small production image:
- based on Node 22 Alpine, about 170 MB
- runs as a non-root user
- has a built-in health check
- shuts down cleanly when the container stops

The database tables are created automatically on first start.

### Everything on one machine (app + Postgres)

On the server, create a `.env` file next to `docker-compose.yml`:

```
POSTGRES_PASSWORD=<a long random password>
COOKIE_SECURE=true
TRUST_PROXY=1
APP_PORT=8080
```

Use `COOKIE_SECURE=true` and `TRUST_PROXY=1` when the app sits behind an HTTPS reverse proxy (nginx, Caddy, Traefik or
a cloud load balancer). Then run:

```bash
docker compose up -d --build
```

The app is on port `APP_PORT`, and the data lives in the `cv_pgdata` Docker volume. On a server, remove the `ports:`
block under `db` so Postgres isn't reachable from outside.

Back up the database:

```bash
docker compose exec -T db pg_dump -U cv_editor cv_editor > backup.sql
```

### Using a managed Postgres, Kubernetes, ECS, Cloud Run, etc.

Build the image and push it to your registry:

```bash
docker build -t <registry>/cv-editor:1.0.0 .
```

```bash
docker push <registry>/cv-editor:1.0.0
```

Run it with these environment variables:

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | `postgres://user:password@host:5432/dbname` |
| `DATABASE_SSL` | for most managed DBs | `true` to connect over TLS |
| `COOKIE_SECURE` | yes, behind HTTPS | `true` marks the login cookie Secure |
| `TRUST_PROXY` | behind a proxy or load balancer | number of proxies in front, usually `1` |
| `PORT` | no | container port, default `8123` |

- **Health checks:** point probes at `GET /healthz`. It returns `200` when the app and database are OK, and `503` when
  the database is unreachable.
- **Scaling:** the app keeps no state on disk, so you can run several replicas behind a load balancer. The one
  exception is the login rate limit, which is counted separately on each replica.
- **Database permissions:** the database user needs permission to create tables on first start.

## How it's built

| Part | Where |
|---|---|
| API server (Express) | `server/index.js` |
| Database schema | `server/schema.sql` |
| Frontend (no build step) | `public/` |

**Tables:** `users`, `sessions`, `cvs` (one per CV a user owns) and `cv_versions` (immutable snapshots
with `content` and `design` as JSONB, a `changes` array and a `note`).

**Security:**
- Passwords are hashed with scrypt.
- Sessions use an httpOnly cookie, and only a hash of the token is stored.
- Every CV query is limited to the logged-in user's own CVs.
- Requests that change data must carry a custom header, which blocks cross-site form attacks.
- Login and registration attempts are rate-limited in memory.
- Set `COOKIE_SECURE=true` when serving over HTTPS.
