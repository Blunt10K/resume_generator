-- Applied automatically when the server starts. Safe to run repeatedly.

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  display_name  TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (lower(email));

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,               -- sha256 of the cookie value; raw token never stored
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

-- One row per CV a user owns (e.g. "Data Science CV", "Teaching CV").
CREATE TABLE IF NOT EXISTS cvs (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cvs_user_idx ON cvs (user_id, updated_at DESC);

-- Immutable snapshots. Every save creates a new row; old versions are never changed.
--   content: what the CV says (name, experience, skills, ...)
--   design:  how it looks. "layout" = template; "format" = accent colour, font, font size
--   changes: which of content / layout / format differ from the previous version
CREATE TABLE IF NOT EXISTS cv_versions (
  id         BIGSERIAL PRIMARY KEY,
  cv_id      BIGINT NOT NULL REFERENCES cvs(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  content    JSONB NOT NULL,
  design     JSONB NOT NULL,
  changes    TEXT[] NOT NULL DEFAULT '{}',
  note       TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (cv_id, version_no)
);
