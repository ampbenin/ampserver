-- Port de models/gestionamp/Report.js (Mongoose) vers D1.
-- coordination_communale_id / institution_specialisee_id : IDs bruts (TEXT),
-- sans FK ni JOIN — même pattern que gestionamp_users (migration 0003) et
-- gestionamp_activities (portée en parallèle par un autre agent). Exactement
-- un des deux doit être renseigné (isolation stricte multi-tenant, imposée
-- côté applicatif dans report.routes.js — SQLite n'a pas de XOR CHECK
-- pratique sans trigger, jugé hors scope ici, même choix que pour le
-- pre("validate") Mongoose original qui est lui aussi une garde applicative).
-- generated_by / validated_by : IDs bruts vers gestionamp_users.id.
CREATE TABLE IF NOT EXISTS gestionamp_reports (
  id TEXT PRIMARY KEY,
  year INTEGER NOT NULL,
  coordination_communale_id TEXT,
  institution_specialisee_id TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  generated_by TEXT NOT NULL,
  validated_by TEXT,
  validated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gestionamp_reports_cc ON gestionamp_reports (coordination_communale_id);
CREATE INDEX IF NOT EXISTS idx_gestionamp_reports_is ON gestionamp_reports (institution_specialisee_id);
