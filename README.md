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

Then open http://localhost:8084 and create an account.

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
| `PORT` | no | container port, default `8084` |

- **Health checks:** point probes at `GET /healthz`. It returns `200` when the app and database are OK, and `503` when
  the database is unreachable.
- **Scaling:** the app keeps no state on disk, so you can run several replicas behind a load balancer. The one
  exception is the login rate limit, which is counted separately on each replica.
- **Database permissions:** the database user needs permission to create tables on first start.

## CV guide

Open http://localhost:8084/help, or click **CV guide** in the editor or the career explorer. It's a step-by-step guide
to writing a strong CV. It covers choosing a target role, choosing between the three layouts, picking knowledge,
skills and competences with the career explorer, and tying them to your experience with an evidence matrix and
action–method–result bullets. It ends with a checklist.

## Career explorer (ESCO)

Open http://localhost:8084/careers, or click **Career explorer** in the CV editor. You don't need to log in.
The explorer uses ESCO v1.2.1, the European Commission's classification of 3,039 occupations and 13,939 skills.

- **Search** (press `/`): find occupations by their name or one of their other names, and skills by name.
- **Occupation map:** every occupation is a dot, coloured by ISCO major group. Occupations with similar skills sit
  close together and are joined by lines. Click a group in the legend to hide or show it.
- **Neighbourhood:** the selected occupation in the centre, its closest professions around it (nearer means more
  similar), and the skills they share.
- **Data model:** the ESCO ontology (`data/model.rdf`), showing its classes and how they relate. The counts show how much
  of each is actually used in the data.
- **Adjacent professions** (side panel): ranked by skill similarity. Each one shows:
  - how many of its essential skills you'd already cover
  - the skills it shares with the selected occupation
  - the essential skills you'd need to add

  You can filter to professions outside the occupation's own ISCO group, to find career pivots.

- **Other languages:** use the language menu next to the search box to search in one of ESCO's 28 languages, or
  in all of them at once. Accents are optional, so `educateur` finds "éducateur". Results show the name that
  matched beside the English one. Each occupation and skill lists its English alternative names, and a
  **Names in other languages** section lists the preferred and alternative names in every language. Your chosen
  language is shown first.

  **Coverage:** search covers every name ESCO has for every released occupation and skill: main and alternative
  names, *hidden* labels (search-only terms such as abbreviations, misspellings and old titles, shown as "Also found
  by"), and the names of obsolete concepts that ESCO replaced with another one (shown as "Formerly"). 303 obsolete
  concepts with no replacement, including 5 occupations such as "wind turbine technician", are not part of the
  explorer. A search for one of them still finds it, under "Withdrawn from ESCO", with a link to the ESCO portal.

  Search runs on the server (`/api/esco/search`, `/api/esco/names/:kind/:i`) from `server/esco-labels/`. The
  server loads those labels the first time they are needed, which uses about 200 MB of memory. If the server
  can't be reached, English search falls back to searching in the browser.

**How similarity is calculated:** each occupation is a list of skills. Essential skills count fully and optional
skills count half. Rare skills carry more weight than common ones such as "communication". The score is the cosine
similarity between two occupations' lists. The code is in `public/esco/similarity.js`.

### Rebuilding the data

The explorer reads compact files in `public/esco/`, generated from the RDF dump. If you get a new ESCO release, put
it in `data/` and run:

```bash
npm run build:esco
```

This takes about 25 seconds. It writes `public/esco/` and the label files in `server/esco-labels/`. You can also give the files explicitly:
`node scripts/build-esco.js data/esco-vX.rdf data/model.rdf`.

The 1.1 GB dump is git-ignored and left out of Docker builds. Only the generated files, about 6 MB (1.3 MB
compressed), are served.

ESCO data © European Union, licensed under CC BY 4.0. The page footer shows this attribution.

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
