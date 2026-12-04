-- Port de controllers/certificateController.js (Express/Mongoose) vers Cloudflare D1.
-- Côté Express, une attestation est un sous-document embarqué dans Volunteer.attestations
-- (voir generateCertificate) : pas d'ID/table propre. On lui donne ici une table dédiée,
-- nécessaire pour que /verify/:id (QR public) et la gestion staff (visibilité, reset,
-- dénonciations) fonctionnent sans dépendre d'un document Mongo.
--
-- IDs bruts TEXT, sans FOREIGN KEY ni JOIN, même choix que le reste du portage :
-- program_id -> volunteer_programs.id (0026_volunteer_programs.sql), volunteer_id ->
-- volunteers.id (0026_volunteer_auth_forms.sql). Toute lecture croisée se fait en
-- best-effort (try/catch côté route).
--
-- DÉCISION (ce portage, 2026-12-04) : contrairement à Express/Cloudinary, le PDF n'est
-- PAS stocké binaire ici (aucun binding R2/Cloudinary équivalent décidé côté Worker à ce
-- stade) — cette table ne garde que les métadonnées + un cliché (nom/programme au moment
-- de la génération). Le PDF est régénéré à la volée à chaque téléchargement
-- (GET /certificates/:id/download) à partir du template SVG + zones du programme, qui
-- restent la source de vérité. Si un futur portage ajoute un binding de stockage (R2),
-- un champ file_url pourra être ajouté ici pour mettre en cache le rendu.
CREATE TABLE IF NOT EXISTS volunteer_certificates (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL,
  volunteer_id TEXT NOT NULL,

  -- Clichés pris à la génération (le programme/volontaire peuvent changer après coup,
  -- même logique que programName/volunteerName côté Express).
  program_name TEXT NOT NULL,
  volunteer_name TEXT NOT NULL,

  statut TEXT NOT NULL DEFAULT 'Mission validée',

  -- Masquée par défaut (même décision utilisateur que côté Express, 2026-09-11) —
  -- un ADMIN/EDITOR doit l'activer manuellement avant qu'elle n'apparaisse dans
  -- "Mon espace" du volontaire.
  visible_to_volunteer INTEGER NOT NULL DEFAULT 0,

  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Un seul certificat par (programme, volontaire), même contrainte que Mongo
-- (un volontaire ne peut pas avoir deux attestations pour le même programme).
CREATE UNIQUE INDEX IF NOT EXISTS idx_volunteer_certificates_unique
  ON volunteer_certificates(program_id, volunteer_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_certificates_program ON volunteer_certificates(program_id);
CREATE INDEX IF NOT EXISTS idx_volunteer_certificates_volunteer ON volunteer_certificates(volunteer_id);

-- Port de attestation.reports[] (sous-document Mongo) — dénonciations reçues depuis la
-- page publique de vérification (bouton "Non, les infos ne correspondent pas").
CREATE TABLE IF NOT EXISTS volunteer_certificate_reports (
  id TEXT PRIMARY KEY,
  certificate_id TEXT NOT NULL,
  anonymous INTEGER NOT NULL DEFAULT 1,
  reporter_name TEXT DEFAULT '',
  message TEXT NOT NULL,
  reported_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_volunteer_certificate_reports_certificate
  ON volunteer_certificate_reports(certificate_id);
