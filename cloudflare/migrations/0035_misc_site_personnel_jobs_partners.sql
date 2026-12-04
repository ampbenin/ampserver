-- Port Express -> D1 : site-settings (singleton), personnel, job-applications,
-- admin partners (routes/admin/partners.js + controllers/admin/partnerController.js
-- + models/Partner.js). Pas d'ALTER sur `newsletters` : la table de la migration
-- 0001_init.sql porte déjà toutes les colonnes nécessaires à l'admin newsletter
-- (id, fullname, email, created_at) — voir adminNewsletter.routes.js.

-- --- site_settings : singleton (un seul logo AMP BENIN global) ---
-- Mirror de models/siteSettings.js. On force une seule ligne via un id fixe
-- ('singleton') plutôt que de répliquer findOne()-ou-create() à chaque lecture.
CREATE TABLE site_settings (
  id TEXT PRIMARY KEY DEFAULT 'singleton',
  amp_logo_url TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO site_settings (id, amp_logo_url, updated_by, created_at, updated_at)
VALUES ('singleton', NULL, NULL, datetime('now'), datetime('now'));

-- --- personnel : mirror de models/personnel.js ---
CREATE TABLE personnel (
  id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT DEFAULT '',
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIF', -- ACTIF | INACTIF
  hired_at TEXT,
  notes TEXT DEFAULT '',
  source_job_posting_id TEXT,
  source_application_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_personnel_category ON personnel (category);
CREATE INDEX idx_personnel_status ON personnel (status);

-- --- job_applications : mirror de models/jobApplication.js ---
-- jobPostingId référence cms_job_postings (migration 0014_cms_job_postings.sql).
CREATE TABLE job_applications (
  id TEXT PRIMARY KEY,
  job_posting_id TEXT NOT NULL,
  applicant_first_name TEXT NOT NULL,
  applicant_last_name TEXT NOT NULL,
  applicant_email TEXT NOT NULL,
  applicant_phone TEXT DEFAULT '',
  responses TEXT NOT NULL DEFAULT '{}', -- JSON, clé = field.id
  status TEXT NOT NULL DEFAULT 'RECEIVED', -- RECEIVED | UNDER_REVIEW | PENDING_VALIDATION | RETAINED | REJECTED
  staff_notes TEXT DEFAULT '',
  reviewed_by TEXT,
  reviewed_at TEXT,
  personnel_id TEXT,
  proposed_category TEXT DEFAULT '',
  proposed_notes TEXT DEFAULT '',
  proposed_by TEXT,
  proposed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Une seule candidature par offre et par email (mirror de l'index unique Mongo).
CREATE UNIQUE INDEX idx_job_applications_job_email ON job_applications (job_posting_id, applicant_email);
CREATE INDEX idx_job_applications_status ON job_applications (job_posting_id, status);

-- --- partners : soumissions publiques de partenariat + admin (routes/admin/partners.js) ---
-- Mirror de models/Partner.js (collection séparée des "members" déjà portés).
CREATE TABLE partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  location TEXT NOT NULL,
  type TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved
  handled_by TEXT,
  handled_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_partners_status ON partners (status);
