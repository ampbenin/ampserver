-- Port de models/gestionamp/Finance.js + controllers/gestionamp/financeController.js
-- (Express/Mongoose) vers D1. Une finance (INCOME/EXPENSE) est rattachée à une
-- activité (gestionamp_activities, table portée en parallèle par un autre agent)
-- et hérite de son espace (coordination_communale_id XOR institution_specialisee_id,
-- copiés depuis l'activité au moment de la création — jamais saisis directement par
-- le client, même logique que financeController.createFinance côté Express).
--
-- Comme pour gestionamp_users/gestionamp_coordinations/gestionamp_institutions :
-- activity_id / coordination_communale_id / institution_specialisee_id / created_by
-- sont de simples IDs bruts (TEXT), sans FK ni JOIN — aucune des tables référencées
-- n'est "peuplée" ici (pas d'équivalent .populate("activityId", "title status") :
-- le titre/statut de l'activité doit être recherché côté client ou par un second
-- appel, voir commentaire dans finance.routes.js).
--
-- La contrainte Mongoose "XOR coordination/institution" (FinanceSchema.pre("validate"))
-- est réappliquée en code applicatif dans finance.routes.js plutôt qu'en CHECK SQL,
-- par cohérence avec le reste du portage (validation faite au niveau route, pas DB).

CREATE TABLE IF NOT EXISTS gestionamp_finances (
  id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL,
  type TEXT NOT NULL, -- 'INCOME' | 'EXPENSE'
  amount REAL NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  coordination_communale_id TEXT,
  institution_specialisee_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gestionamp_finances_activity_id ON gestionamp_finances (activity_id);
CREATE INDEX IF NOT EXISTS idx_gestionamp_finances_coordination_communale_id ON gestionamp_finances (coordination_communale_id);
CREATE INDEX IF NOT EXISTS idx_gestionamp_finances_institution_specialisee_id ON gestionamp_finances (institution_specialisee_id);
