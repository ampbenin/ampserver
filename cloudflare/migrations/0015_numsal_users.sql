-- Port de models/numsal/NumsalUser.js (Express/Mongoose) vers Cloudflare D1.
-- Plateforme NumSAL (numsal.ampbenin.org) — indépendante de gestionamp.

CREATE TABLE IF NOT EXISTS numsal_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('APPRENANT', 'FORMATEUR', 'TUTEUR', 'ADMIN')),
  phone TEXT DEFAULT '',
  bio TEXT DEFAULT '',
  -- Liste d'IDs (JSON TEXT) : un tuteur suit un sous-ensemble d'apprenants.
  -- Pas de table de jointure séparée, même simplification que côté Mongoose
  -- (échelle attendue : une cohorte de formation).
  assigned_learner_ids TEXT DEFAULT '[]',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  password_reset_token_hash TEXT,
  password_reset_expires TEXT,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_numsal_users_role ON numsal_users(role);
