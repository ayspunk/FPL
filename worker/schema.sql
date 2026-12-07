-- D1 fpl-users: daftar pengguna PWA (diisi worker lewat POST /track).
-- Terapkan: npx wrangler d1 execute fpl-users --remote --file schema.sql
CREATE TABLE IF NOT EXISTS users (
  entry_id    INTEGER PRIMARY KEY,
  team_name   TEXT,
  player_name TEXT,
  first_seen  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  visits      INTEGER NOT NULL DEFAULT 1,
  last_ua     TEXT
);
