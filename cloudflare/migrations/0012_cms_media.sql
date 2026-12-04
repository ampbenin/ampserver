-- Port du modèle CMS Media (Express: models/cms/Media.js)
-- N'indexe que les métadonnées du fichier : le binaire reste sur Cloudinary (ou,
-- côté Workers, sur le futur backend d'upload choisi — voir commentaire dans
-- cloudflare/src/routes/cms/media.routes.js sur la route POST / laissée en 501).
CREATE TABLE IF NOT EXISTS cms_media (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  public_id TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT 'ong-site/cms',
  alt TEXT NOT NULL DEFAULT '',
  uploaded_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_media_created_at ON cms_media (created_at DESC);
