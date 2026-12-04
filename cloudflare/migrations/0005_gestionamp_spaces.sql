-- Port de models/gestionamp/CoordinationCommunale.js et InstitutionSpecialisee.js
-- (Express/Mongoose) vers D1. Deux "espaces" quasi-identiques : coordinations
-- communales (champ métier "commune") et institutions spécialisées (champ
-- métier "domaine"), rattachés par gestionamp_users.coordination_communale_id /
-- institution_specialisee_id (déjà en prod, migration 0003) et par
-- gestionamp_activities.coordination_communale_id / institution_specialisee_id
-- (table livrée en parallèle par un autre agent).

CREATE TABLE IF NOT EXISTS gestionamp_coordinations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  commune TEXT,
  description TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gestionamp_institutions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  domaine TEXT,
  description TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
