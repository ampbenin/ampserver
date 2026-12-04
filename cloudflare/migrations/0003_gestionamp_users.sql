-- Port de models/gestionamp/User.js (Mongoose) vers D1 (SQLite).
-- coordination_communale_id / institution_specialisee_id : IDs bruts (TEXT),
-- sans FK ni JOIN — les tables GestionAmpCoordinationCommunale /
-- GestionAmpInstitutionSpecialisee n'existent pas encore côté D1 (portage
-- ultérieur par un autre agent). /me renvoie donc ces champs en IDs bruts,
-- jamais en objets peuplés (pas de .populate() possible ici).
-- supervised_assignments / partner_program_ids : JSON stringifié en TEXT,
-- même pattern que "interests" dans members (member.routes.js).
CREATE TABLE gestionamp_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL,
  role TEXT NOT NULL,
  coordination_communale_id TEXT,
  institution_specialisee_id TEXT,
  supervised_assignments TEXT NOT NULL DEFAULT '[]',
  partner_program_ids TEXT NOT NULL DEFAULT '[]',
  partner_logo_url TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  password_reset_token_hash TEXT,
  password_reset_expires TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
