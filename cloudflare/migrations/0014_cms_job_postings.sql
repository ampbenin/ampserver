-- Port de models/cms/JobPosting.js (Mongoose) vers D1.
-- Remplace makeSimpleCrud/slugCrud : cette collection n'a pas de slug, et porte
-- des droits délégués par personne (staff_access) nécessitant une vérification
-- par item dans le contrôleur (voir controllers/cms/jobPostingsController.js
-- côté Express et src/routes/cms/job.routes.js côté Worker), pas au niveau route.
--
-- application_form : sous-document Mongoose { fields, estimatedDuration,
-- backgroundColor, textColor } aplati en JSON texte (TEXT), faute de type
-- objet/array natif en D1/SQLite — mêmes conventions que `translations` dans
-- cms_programmes (migration 0010).
--
-- staff_access : tableau Mongoose [{ userId, canEditForm, canViewApplications,
-- canReviewApplications }] stocké en JSON stringifié en TEXT, même pattern que
-- `supervised_assignments` dans gestionamp_users (migration 0003). userId
-- référence gestionamp_users.id, en IDs bruts dans le JSON (pas de FK ni de
-- JOIN possible, comme partout ailleurs dans ce schéma D1).
--
-- updated_by référence gestionamp_users.id (pas de contrainte FK).
-- deadline : stocké en TEXT ISO-8601 (ou NULL = pas de date limite), comparé
-- lexicographiquement à la date du jour côté route publique (ISO-8601 trie
-- correctement en ordre lexical).

CREATE TABLE IF NOT EXISTS cms_job_postings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT DEFAULT '',
  location TEXT DEFAULT '',
  apply_url TEXT NOT NULL,
  application_link TEXT DEFAULT '',
  deadline TEXT,
  "order" INTEGER NOT NULL DEFAULT 0,
  application_form TEXT NOT NULL DEFAULT '{"fields":[],"estimatedDuration":"","backgroundColor":"","textColor":""}',
  status TEXT NOT NULL DEFAULT 'DRAFT',
  staff_access TEXT NOT NULL DEFAULT '[]',
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
