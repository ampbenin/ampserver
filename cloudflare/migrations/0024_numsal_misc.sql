-- Port de 3 petits modules NumSAL (Express -> Cloudflare D1) :
-- form templates (models/numsal/NumsalFormTemplate.js), home stats
-- (NumsalHomeStat.js) et mentor notes (NumsalMentorNote.js).
-- numsal_form_templates : bibliotheque de formulaires de candidature reutilisables
-- entre programmes (FORMATEUR/ADMIN uniquement). fields = JSON (tableau de champs,
-- deja filtre des champs "locked" cote controleur, comme en Express).
CREATE TABLE IF NOT EXISTS numsal_form_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  fields TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- numsal_home_stats : chiffres-cles affiches sur la page d'accueil publique,
-- saisis a la main par l'ADMIN (pas calcules). order_num pour l'ordre
-- d'affichage ("order" est un mot reserve SQL, d'ou ce nom de colonne).
CREATE TABLE IF NOT EXISTS numsal_home_stats (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  value TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '',
  order_num INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- numsal_mentor_notes : notes de suivi append-only qu'un tuteur laisse pour
-- un de ses apprenants assignes. tutor_id / learner_id : IDs bruts TEXT vers
-- numsal_users, sans FK/JOIN (cette table est creee/en cours par un autre
-- agent au moment de ce portage).
CREATE TABLE IF NOT EXISTS numsal_mentor_notes (
  id TEXT PRIMARY KEY,
  tutor_id TEXT NOT NULL,
  learner_id TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_numsal_mentor_notes_learner ON numsal_mentor_notes (learner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_numsal_mentor_notes_tutor ON numsal_mentor_notes (tutor_id);
