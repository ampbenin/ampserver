-- Port du module CMS "pages" et "campaigns" (Express: controllers/cms/pageController.js,
-- controllers/cms/campaignController.js, models/cms/CmsPage.js, models/cms/Campaign.js).
-- Documents-clé : une ligne par pageKey / slug (upsert), contenu riche stocké en JSON (TEXT).

CREATE TABLE IF NOT EXISTS cms_pages (
  page_key TEXT PRIMARY KEY, -- enum Mongoose: home | a-propos | programmes
  zones TEXT NOT NULL DEFAULT '{}', -- JSON.stringify(zones) - forme libre selon pageKey
  status TEXT NOT NULL DEFAULT 'DRAFT', -- DRAFT | PUBLISHED
  updated_by TEXT, -- id GestionAmpUser (texte, pas de FK cross-domaine)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cms_campaigns (
  slug TEXT PRIMARY KEY,
  sections TEXT NOT NULL DEFAULT '{}', -- JSON.stringify({ actuImages, stats, timeline, gallery })
  daily_articles TEXT NOT NULL DEFAULT '[]', -- JSON.stringify([{ day, title, date, body, gallery }])
  status TEXT NOT NULL DEFAULT 'DRAFT', -- DRAFT | PUBLISHED
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
