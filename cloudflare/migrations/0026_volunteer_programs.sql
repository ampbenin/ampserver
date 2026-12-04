-- Port de models/VolunteerProgram.js (Express/Mongoose) vers Cloudflare D1.
-- Remplace l'ancien système "Mission" (décommissionné) — ce module est le
-- système ACTUEL de programmes de volontariat, aligné sur le pattern
-- "programme + candidature" déjà porté pour NumSAL (0020_numsal_courses.sql).
--
-- Lié en IDs bruts TEXT à gestionamp_users (0003_gestionamp_users.sql), sans
-- JOIN/clé étrangère déclarée, même choix que le reste de ce portage.
--
-- NE PORTE PAS la génération de certificat (un autre agent s'en occupe) :
-- les colonnes certificate_* ci-dessous ne font que STOCKER les champs de
-- template (URL/format/zones/description) tels quels, sans logique de rendu.
--
-- tasks : sous-documents Mongoose (VolunteerProgramSchema.tasks) sans
-- identité propre en dehors de leur `id` client-généré — stockés en JSON TEXT
-- plutôt qu'en table séparée, même choix que "lessons" côté numsal_courses
-- (pas de requête qui a besoin de les filtrer/joindre indépendamment du
-- programme parent).
CREATE TABLE IF NOT EXISTS volunteer_programs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  cover_image_url TEXT DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED', 'CLOSED')) DEFAULT 'DRAFT',
  location TEXT DEFAULT '',
  start_date TEXT,
  end_date TEXT,
  capacity INTEGER,
  access_mode TEXT NOT NULL CHECK (access_mode IN ('OPEN', 'APPLICATION')) DEFAULT 'APPLICATION',
  application_deadline TEXT,
  brand_color TEXT DEFAULT '',
  contact_whatsapp TEXT DEFAULT '',
  contact_email TEXT DEFAULT '',
  admission_instructions TEXT DEFAULT '',

  -- JSON TEXT : ["<gestionamp_users.id>", ...] — réviseurs additionnels
  -- (ADMIN/EDITOR affecté gérés séparément, voir editor_ids ci-dessous).
  reviewer_ids TEXT NOT NULL DEFAULT '[]',
  -- JSON TEXT : [{ userId, applicationIds: [...] }, ...] — portée de
  -- candidatures par réviseur (voir getReviewerApplicationScope côté
  -- Express). applicationIds vide = accès à toutes les candidatures.
  reviewer_scopes TEXT NOT NULL DEFAULT '[]',
  -- JSON TEXT : ["<gestionamp_users.id>", ...] — comptes EDITOR affectés à
  -- CE programme (pleins pouvoirs "comme ADMIN" sur ce programme uniquement).
  editor_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,

  -- JSON TEXT : { fields: [...], estimatedDuration: "" } — pertinent
  -- uniquement quand access_mode = 'APPLICATION'.
  application_form TEXT NOT NULL DEFAULT '{"fields":[],"estimatedDuration":""}',

  -- JSON TEXT : [{ id, title, description, recurrence, status,
  -- scheduledPublishAt, publishedAt, dueAt, displayStyle, isFinalReport,
  -- proofForm }, ...]
  tasks TEXT NOT NULL DEFAULT '[]',
  mission_validation_threshold INTEGER NOT NULL DEFAULT 100,
  missions_finalized_at TEXT,

  -- Bannière "Barre des partenaires" — propre à CE programme.
  partners_bar_image_url TEXT,

  -- ─── Certificat — champs de template STOCKÉS TELS QUELS, aucune logique
  -- de génération ici (voir note en tête de fichier).
  certificate_template_url TEXT,
  certificate_template_public_id TEXT,
  certificate_template_format TEXT CHECK (certificate_template_format IN ('svg', 'raster') OR certificate_template_format IS NULL),
  -- JSON TEXT : [{ nom, x, y, width, height, fontSize, color }, ...]
  certificate_zones TEXT NOT NULL DEFAULT '[]',
  certificate_description TEXT DEFAULT '',

  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_volunteer_programs_status ON volunteer_programs(status);
CREATE INDEX IF NOT EXISTS idx_volunteer_programs_created_by ON volunteer_programs(created_by);
