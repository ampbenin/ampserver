-- Port de models/volunteer.js (comptes "Mon espace", champs compte
-- uniquement) + models/volunteerFormTemplate.js vers Cloudflare D1.
-- Voir controllers/volunteerAuthController.js + volunteerFormTemplateController.js
-- (Express). N'inclut PAS les champs métier complets de Volunteer
-- (programs/attestations/statut/dateNaissance...), toujours portés par
-- server-amp-sites Express pour l'instant — seule l'authentification
-- "Mon espace" est portée ici (voir le brief de ce chantier).

CREATE TABLE IF NOT EXISTS volunteers (
  id TEXT PRIMARY KEY,
  nom TEXT NOT NULL,
  prenom TEXT NOT NULL,
  full_name TEXT,
  email TEXT NOT NULL UNIQUE,
  telephone TEXT DEFAULT '',
  -- NULL = compte pas encore activé (profil créé par le staff ou via une
  -- candidature mais jamais réclamé) — voir volunteerAuthController.register.
  password TEXT DEFAULT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  password_reset_token_hash TEXT,
  password_reset_expires TEXT,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_volunteers_email ON volunteers(email);

-- Port de models/volunteerSanction.js, minimal : seulement ce que "Mon
-- espace" (login + bandeau d'avertissement) consulte aujourd'hui
-- (volunteerAuthController.login / .me / .acknowledgeWarning). La gestion
-- disciplinaire complète (création de sanctions par le staff) reste côté
-- Express tant qu'elle n'est pas elle-même portée.
-- Schema reconcilie avec 0032_volunteer_discipline.sql (meme table creee par
-- un agent parallele avec report_id en plus) : comme cette migration 0026
-- s'applique en premier (ordre alphabetique), c'est CETTE definition qui
-- fait foi via CREATE TABLE IF NOT EXISTS -- elle doit donc etre le
-- sur-ensemble des deux versions.
CREATE TABLE IF NOT EXISTS volunteer_sanctions (
  id TEXT PRIMARY KEY,
  volunteer_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('WARNING', 'SUSPENSION', 'BAN')),
  reason TEXT NOT NULL,
  report_id TEXT,
  applied_by TEXT,
  applied_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  suspended_until TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'LIFTED')),
  lifted_by TEXT,
  lifted_at TEXT,
  lift_reason TEXT DEFAULT '',
  acknowledged_at TEXT,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_volunteer_sanctions_volunteer ON volunteer_sanctions(volunteer_id);

-- Port de models/volunteerFormTemplate.js (mirror de numsal_form_templates,
-- voir migration 0024_numsal_misc.sql). `fields` = JSON TEXT (ApplicationFieldSchema).
CREATE TABLE IF NOT EXISTS volunteer_form_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  fields TEXT NOT NULL DEFAULT '[]',
  is_spontaneous_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
