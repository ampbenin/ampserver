-- Port de models/volunteerReport.js, models/volunteerSanction.js et
-- models/blacklistedVolunteer.js (Express/Mongoose) vers Cloudflare D1.
-- Voir controllers/volunteerDisciplineController.js pour la logique métier
-- (signalement/traitement/sanctions/liste noire des volontaires).
--
-- Lié en IDs bruts TEXT à volunteer_programs, volunteer_applications,
-- volunteers et gestionamp_users (tables portées en parallèle par d'autres
-- agents) — sans JOIN/clé étrangère déclarée, même choix que le reste de ce
-- portage.

CREATE TABLE IF NOT EXISTS volunteer_reports (
  id TEXT PRIMARY KEY,
  volunteer_id TEXT NOT NULL,
  program_id TEXT NOT NULL,
  reported_by TEXT NOT NULL,
  -- Dénormalisé au moment du signalement (même raison que côté Express :
  -- le JWT gestionamp porte le rôle mais pas le nom).
  reported_by_role TEXT DEFAULT '',
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'REVIEWED')) DEFAULT 'PENDING',
  reviewed_by TEXT,
  reviewed_at TEXT,
  resolution TEXT CHECK (resolution IN ('WARNING', 'SUSPENSION', 'BAN', 'DISMISSED') OR resolution IS NULL),
  sanction_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_volunteer_reports_volunteer ON volunteer_reports(volunteer_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_reports_program ON volunteer_reports(program_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_reports_status ON volunteer_reports(status);

-- volunteer_sanctions est deja cree par 0026_volunteer_auth_forms.sql (agent
-- parallele), avec un schema reconcilie incluant report_id -- pas recree ici
-- pour eviter que CREATE TABLE IF NOT EXISTS ne masque silencieusement une
-- divergence entre les deux definitions.
CREATE INDEX IF NOT EXISTS idx_volunteer_sanctions_volunteer ON volunteer_sanctions(volunteer_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_sanctions_status ON volunteer_sanctions(status);

-- Archive des volontaires bannis (voir en-tête de
-- models/blacklistedVolunteer.js : seule trace qui survit après suppression
-- du compte Volunteer correspondant).
CREATE TABLE IF NOT EXISTS blacklisted_volunteers (
  id TEXT PRIMARY KEY,
  nom TEXT NOT NULL,
  prenom TEXT NOT NULL,
  email TEXT NOT NULL,
  telephone TEXT DEFAULT '',
  reason TEXT NOT NULL,
  banned_at TEXT NOT NULL,
  banned_by TEXT NOT NULL,
  original_volunteer_id TEXT,
  sanction_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blacklisted_volunteers_email ON blacklisted_volunteers(email);
