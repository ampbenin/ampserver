-- Port de models/cms/Action.js et models/cms/Article.js (Express/Mongoose) vers D1.
-- Module CMS (distinct de gestionamp).
--
-- cms_actions : collection "simple" (pas de slug, pas de page de détail) — voir
-- controllers/cms/makeSimpleCrud.js côté Express (listPublished triée par
-- order/createdAt, CRUD admin par id réservé ADMIN+EDITOR).
--
-- cms_articles : collection "à slug" mais plus riche que Programme/Institution
-- (0010) — sous-structures (stats, pillars, gallery, testimonials, faq) et
-- `publishedAt` dédié, portées depuis controllers/cms/articleController.js.
--
-- `translations`, `tags` et les sous-structures d'Article sont stockées en JSON
-- texte (TEXT), faute de type Map/Array natif en D1/SQLite.
-- `updated_by` référence gestionamp_users.id (pas de contrainte FK, comme
-- ailleurs dans ce schéma D1) plutôt qu'un ObjectId Mongo.

CREATE TABLE IF NOT EXISTS cms_actions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  media TEXT DEFAULT '',
  type TEXT NOT NULL DEFAULT 'image',
  theme TEXT DEFAULT '',
  year INTEGER,
  report_url TEXT DEFAULT '',
  "order" INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  translations TEXT DEFAULT '{}',
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cms_articles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  excerpt TEXT DEFAULT '',
  cover_image TEXT DEFAULT '',
  body TEXT DEFAULT '',
  tags TEXT DEFAULT '[]',
  external_link TEXT DEFAULT '',
  date TEXT DEFAULT '',
  stats TEXT DEFAULT '[]',
  pillars TEXT DEFAULT '[]',
  gallery TEXT DEFAULT '[]',
  testimonials TEXT DEFAULT '[]',
  faq TEXT DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'DRAFT',
  published_at TEXT,
  translations TEXT DEFAULT '{}',
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_actions_status_order ON cms_actions (status, "order");
CREATE INDEX IF NOT EXISTS idx_cms_articles_status_published ON cms_articles (status, published_at);
