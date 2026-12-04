-- Port de models/numsal/NumsalCourse.js + NumsalApplication.js + NumsalEnrollment.js
-- (Express/Mongoose) vers Cloudflare D1. Plateforme NumSAL — table liée en IDs
-- bruts TEXT à numsal_users (0015_numsal_users.sql), sans JOIN/clé étrangère
-- déclarée, même choix que le reste de ce portage.

-- Un programme = une liste ordonnée de leçons, stockées en JSON TEXT (lessons)
-- plutôt qu'en table séparée : un sous-document Mongoose (LessonSchema) sans
-- identité propre côté D1 autre que son "_id" généré ici lui-même, pas de
-- requête qui a besoin de les filtrer/joindre indépendamment du cours parent.
CREATE TABLE IF NOT EXISTS numsal_courses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  trainer_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED', 'CLOSED')) DEFAULT 'DRAFT',
  cover_image_url TEXT DEFAULT '',
  -- JSON TEXT : [{ id, title, order, contentType, contentBody, contentUrl }, ...]
  lessons TEXT NOT NULL DEFAULT '[]',
  brand_color TEXT DEFAULT '',
  duration TEXT DEFAULT '',
  application_deadline TEXT,
  featured_on_home INTEGER NOT NULL DEFAULT 0,
  modality TEXT NOT NULL CHECK (modality IN ('ONLINE', 'IN_PERSON', 'HYBRID')) DEFAULT 'ONLINE',
  access_mode TEXT NOT NULL CHECK (access_mode IN ('OPEN', 'APPLICATION')) DEFAULT 'APPLICATION',
  -- JSON TEXT : ["<numsal_users.id>", ...] — tuteurs rattachés.
  tutor_ids TEXT NOT NULL DEFAULT '[]',
  admission_instructions TEXT DEFAULT '',
  contact_whatsapp TEXT DEFAULT '',
  contact_email TEXT DEFAULT '',
  -- JSON TEXT : { fields: [...], estimatedDuration: "" }
  application_form TEXT NOT NULL DEFAULT '{"fields":[],"estimatedDuration":""}',
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_numsal_courses_status ON numsal_courses(status);
CREATE INDEX IF NOT EXISTS idx_numsal_courses_trainer ON numsal_courses(trainer_id);

CREATE TABLE IF NOT EXISTS numsal_applications (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  applicant_name TEXT NOT NULL,
  applicant_email TEXT NOT NULL,
  applicant_phone TEXT DEFAULT '',
  -- JSON TEXT : { "<fieldId>": <valeur>, ... }
  responses TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED')) DEFAULT 'PENDING',
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Équivalent de l'index unique Mongoose { courseId, applicantEmail } — empêche
-- une double candidature de la même personne au même programme.
CREATE UNIQUE INDEX IF NOT EXISTS idx_numsal_applications_course_email
  ON numsal_applications(course_id, applicant_email);
CREATE INDEX IF NOT EXISTS idx_numsal_applications_course ON numsal_applications(course_id);

CREATE TABLE IF NOT EXISTS numsal_enrollments (
  id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL,
  course_id TEXT NOT NULL,
  enrolled_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- JSON TEXT : ["<lessonId>", ...]
  completed_lesson_ids TEXT NOT NULL DEFAULT '[]',
  last_activity_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_numsal_enrollments_learner_course
  ON numsal_enrollments(learner_id, course_id);
CREATE INDEX IF NOT EXISTS idx_numsal_enrollments_course ON numsal_enrollments(course_id);
