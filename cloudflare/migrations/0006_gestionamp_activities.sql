-- Port de models/gestionamp/Activity.js (Mongoose) vers D1.
-- coordination_communale_id / institution_specialisee_id : IDs bruts (TEXT),
-- jamais peuplés (pas de JOIN), même pattern que gestionamp_users (migration
-- 0003) et gestionamp_coordinations/gestionamp_institutions (migration 0005,
-- livrée en parallèle par un autre agent — pas de FK ici volontairement, pour
-- ne pas dépendre de l'ordre d'application des migrations entre agents).
--
-- La contrainte Mongoose "une activité a CC XOR IS, jamais les deux, jamais
-- aucun" (ActivitySchema.pre("validate")) n'est pas reproduite en CHECK SQL
-- ici : elle est appliquée côté code (activity.routes.js), comme le reste de
-- la logique métier du contrôleur Express porté. SQLite CHECK aurait pu
-- l'exprimer (xor via (cc IS NOT NULL) != (is IS NOT NULL)) mais on garde la
-- validation côté application pour rester cohérent avec le reste du portage
-- (ex. rôle EC/IS déjà validé en JS dans user.routes.js).
CREATE TABLE gestionamp_activities (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'DRAFT', -- DRAFT | SUBMITTED | VALIDATED
  coordination_communale_id TEXT,
  institution_specialisee_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_gestionamp_activities_cc ON gestionamp_activities(coordination_communale_id);
CREATE INDEX idx_gestionamp_activities_is ON gestionamp_activities(institution_specialisee_id);
