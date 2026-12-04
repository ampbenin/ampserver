-- Port de models/numsal/NumsalEnrollment.js (Express/Mongoose) vers Cloudflare D1.
-- Plateforme NumSAL (numsal.ampbenin.org) — indépendante de gestionamp.
--
-- Une inscription d'un apprenant (numsal_users) à un cours (numsal_courses, table
-- portée en parallèle par un autre agent — non jointe, voir commentaire en tête de
-- enrollment.routes.js). completed_lesson_ids est stocké en JSON TEXT (liste d'ids
-- de leçons), même simplification que assigned_learner_ids dans 0015_numsal_users.sql.
-- Le % de progression n'est jamais stocké : calculé à la lecture à partir de
-- lessons.length côté numsal_courses, pour ne pas se désynchroniser si le
-- formateur modifie ses leçons après coup (voir withProgress() côté Express).

CREATE TABLE IF NOT EXISTS numsal_enrollments (
  id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL,
  course_id TEXT NOT NULL,
  enrolled_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_lesson_ids TEXT NOT NULL DEFAULT '[]',
  last_activity_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Equivalent de l'index unique Mongoose { learnerId: 1, courseId: 1 }.
CREATE UNIQUE INDEX IF NOT EXISTS idx_numsal_enrollments_learner_course
  ON numsal_enrollments(learner_id, course_id);

CREATE INDEX IF NOT EXISTS idx_numsal_enrollments_course ON numsal_enrollments(course_id);
CREATE INDEX IF NOT EXISTS idx_numsal_enrollments_learner ON numsal_enrollments(learner_id);
