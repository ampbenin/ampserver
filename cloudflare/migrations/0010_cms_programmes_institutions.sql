-- Port de models/cms/Programme.js et models/cms/Institution.js (Express/Mongoose)
-- vers D1. Module CMS (distinct de gestionamp) : collections "à slug" partageant
-- exactement la même forme (liste publique triée par `order`, détail public par
-- slug, CRUD admin réservé ADMIN+EDITOR) — voir controllers/cms/makeSlugCrud.js
-- côté Express et cloudflare/src/routes/cms/slugCrud.helper.js côté Worker.
--
-- `translations` et `missions` (Institution uniquement) sont stockés en JSON
-- texte (TEXT), faute de type Map/Array natif en D1/SQLite.
-- `updated_by` référence gestionamp_users.id (pas de contrainte FK, comme
-- ailleurs dans ce schéma D1) plutôt qu'un ObjectId Mongo.

CREATE TABLE IF NOT EXISTS cms_programmes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  image TEXT DEFAULT '',
  "order" INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  translations TEXT DEFAULT '{}',
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cms_institutions (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  image TEXT DEFAULT '',
  missions TEXT DEFAULT '[]',
  "order" INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  translations TEXT DEFAULT '{}',
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_programmes_status_order ON cms_programmes (status, "order");
CREATE INDEX IF NOT EXISTS idx_cms_institutions_status_order ON cms_institutions (status, "order");
