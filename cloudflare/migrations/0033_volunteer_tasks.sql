-- Port de controllers/volunteerTaskController.js + models/volunteerTaskSubmission.js
-- (Express/Mongoose) vers Cloudflare D1 — suivi des tâches de mission des
-- volontaires (programmes de volontariat, voir 0026_volunteer_programs.sql).
--
-- volunteer_task_submissions : une ligne = la preuve fournie par un
-- volontaire pour UNE occurrence d'UNE tâche de volunteer_programs.tasks
-- (JSON). occurrence_date = '' (chaîne vide, pas NULL, pour que la
-- contrainte UNIQUE ci-dessous fonctionne en SQLite : NULL n'est jamais égal
-- à NULL dans un index UNIQUE) pour une tâche ONCE ; sinon la date (minuit,
-- ISO) de l'échéance DAILY/WEEKLY concernée.
--
-- program_id/volunteer_id/task_id : IDs bruts TEXT vers volunteer_programs/
-- volunteers, sans JOIN/clé étrangère déclarée, même choix que le reste de
-- ce portage. reviewed_by : ID brut TEXT vers gestionamp_users.
CREATE TABLE IF NOT EXISTS volunteer_task_submissions (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL,
  volunteer_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  occurrence_date TEXT NOT NULL DEFAULT '',

  -- JSON TEXT : { "<fieldId>": <valeur>, ... } — valeur IMAGE = tableau d'URLs.
  responses TEXT NOT NULL DEFAULT '{}',
  -- JSON TEXT : copie figée des champs de preuve (task.proofForm.fields) TELS
  -- QU'ILS ÉTAIENT au moment de CETTE soumission — voir submitTask (Express),
  -- fiable même si la tâche a changé/disparu depuis. [] pour les lignes
  -- antérieures à ce champ (repli best-effort sur la définition actuelle).
  proof_fields_snapshot TEXT NOT NULL DEFAULT '[]',

  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')) DEFAULT 'PENDING',
  submitted_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),

  reviewed_by TEXT,
  reviewed_at TEXT,
  review_note TEXT NOT NULL DEFAULT '',
  -- Note interne staff (jamais exposée au volontaire), distincte de review_note.
  internal_note TEXT NOT NULL DEFAULT '',

  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Une seule soumission par (programme, volontaire, tâche, occurrence) — une
-- resoumission (après rejet, ou avant l'échéance) met à jour cette même
-- ligne plutôt que d'en créer une nouvelle (upsert applicatif, voir route).
CREATE UNIQUE INDEX IF NOT EXISTS idx_volunteer_task_submissions_unique
  ON volunteer_task_submissions(program_id, volunteer_id, task_id, occurrence_date);
CREATE INDEX IF NOT EXISTS idx_volunteer_task_submissions_program ON volunteer_task_submissions(program_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_task_submissions_volunteer ON volunteer_task_submissions(volunteer_id);

-- volunteer_mission_assignments : statut de mission d'UN volontaire sur UN
-- programme (statut/assignedAt/finalReportReopenedAt — sous-document
-- Volunteer.programs[] côté Express). PAS encore porté ailleurs sur D1 au
-- moment de ce chantier (0026_volunteer_auth_forms.sql ne porte que le
-- compte "Mon espace" lui-même, sans les champs d'affectation à un
-- programme) : ce module en devient donc la source de vérité best-effort
-- pour le suivi de tâches, en lecture ET écriture. Si un autre portage
-- introduit plus tard une table/colonne équivalente ailleurs, les deux
-- devront être réconciliées — non traité ici (hors périmètre de ce
-- chantier).
CREATE TABLE IF NOT EXISTS volunteer_mission_assignments (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL,
  volunteer_id TEXT NOT NULL,
  -- Mêmes valeurs que Volunteer.programs[].statut côté Express.
  statut TEXT NOT NULL CHECK (statut IN ('Non disponible', 'Mission validée', 'Refusé')) DEFAULT 'Non disponible',
  assigned_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  final_report_reopened_at TEXT,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_volunteer_mission_assignments_unique
  ON volunteer_mission_assignments(program_id, volunteer_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_mission_assignments_program ON volunteer_mission_assignments(program_id);
