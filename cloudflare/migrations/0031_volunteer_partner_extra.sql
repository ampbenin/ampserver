-- Table requise par le portage "volunteer-program-partner" (routes/volunteer/programPartner.routes.js)
-- qui n'est couverte par aucune autre migration en cours (volunteer_programs/volunteer_applications
-- sont portées en parallèle, migration 0030, par un autre agent) : le fil de discussion
-- partenaire <-> staff (ADMIN/EDITOR) sur un programme de volontariat, port de
-- models/volunteerProgramPartnerComment.js (Express/Mongo).
-- IDs en TEXT bruts, sans FOREIGN KEY ni JOIN (programId référence volunteer_programs.id,
-- partnerId/repliedBy référencent gestionamp_users.id — vérifiés en code applicatif).
CREATE TABLE IF NOT EXISTS volunteer_program_partner_comments (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  text TEXT NOT NULL,
  reply TEXT,
  replied_at TEXT,
  replied_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_volunteer_partner_comments_program ON volunteer_program_partner_comments(program_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_partner_comments_partner ON volunteer_program_partner_comments(partner_id);
