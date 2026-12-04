-- Table requise par le portage "volunteer-applications" (routes/volunteer/application.routes.js),
-- port de controllers/volunteerApplicationController.js + volunteerApplicationGroupController.js
-- (Express/Mongoose) vers D1. IDs en TEXT bruts, sans FOREIGN KEY ni JOIN :
-- program_id référence volunteer_programs.id (migration 0030, portée en parallèle par un autre
-- agent — non confirmée au moment de ce portage), reviewed_by/created_by référencent
-- gestionamp_users.id, volunteer_id référence volunteers.id (migration 0029, idem, en parallèle).
-- Toute lecture croisée vers ces deux tables se fait en best-effort (try/catch côté route),
-- jamais en JOIN SQL, au cas où elles ne seraient pas encore déployées.

CREATE TABLE IF NOT EXISTS volunteer_applications (
  id TEXT PRIMARY KEY,
  program_id TEXT,                 -- NULL = candidature spontanée (hors programme précis)
  applicant_first_name TEXT NOT NULL,
  applicant_last_name TEXT NOT NULL,
  applicant_email TEXT NOT NULL,
  applicant_phone TEXT DEFAULT '',
  responses TEXT NOT NULL DEFAULT '{}',   -- JSON (clé = field.id du formulaire)
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | ACCEPTED | REJECTED
  reviewed_by TEXT,
  reviewed_at TEXT,
  volunteer_id TEXT,                -- rempli à l'acceptation (voir finalizeAcceptance)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Equivalent de l'index partiel unique Mongo (programId, applicantEmail) — n'empêche
-- les doublons que pour une candidature rattachée à un programme (program_id NOT NULL) ;
-- les candidatures spontanées (program_id NULL) peuvent se répéter dans le temps, comme
-- côté Express.
CREATE UNIQUE INDEX IF NOT EXISTS idx_volunteer_applications_program_email
  ON volunteer_applications(program_id, applicant_email)
  WHERE program_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_volunteer_applications_program ON volunteer_applications(program_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_applications_email ON volunteer_applications(applicant_email);
CREATE INDEX IF NOT EXISTS idx_volunteer_applications_status ON volunteer_applications(status);

-- Port de models/volunteerApplicationGroup.js — "tag" nommé regroupant des candidatures
-- d'un même programme (member_ids en JSON TEXT, comme tutor_ids dans numsal_courses :
-- pas de JOIN/recherche JSON native fiable en D1, filtrage/validation en code applicatif).
CREATE TABLE IF NOT EXISTS volunteer_application_groups (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL,
  name TEXT NOT NULL,
  application_ids TEXT NOT NULL DEFAULT '[]', -- JSON (liste d'ids volunteer_applications.id)
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_volunteer_application_groups_program ON volunteer_application_groups(program_id);
