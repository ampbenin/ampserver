import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/numsal/enrollmentController.js + routes/numsal/enrollmentRoutes.js
// (Express/Mongoose) vers Cloudflare D1 (binding "DB"), table "numsal_enrollments"
// (migration 0023). Plateforme NumSAL — indépendante de gestionamp.
//
// Hypothèses/simplifications assumées :
// - numsal_courses (table portée en parallèle par un autre agent, pas encore
//   confirmée au moment de ce portage) est supposée avoir au minimum les colonnes
//   id, title, description, cover_image_url, lessons (JSON TEXT, liste de leçons
//   avec un champ id), status ('PUBLISHED' / autre), access_mode ('OPEN' / autre),
//   trainer_id — mêmes conventions snake_case que le reste du portage D1. Si son
//   schéma diffère, seules les requêtes SELECT ci-dessous sur gestionamp... pardon,
//   numsal_courses seraient à ajuster.
// - numsal_users.assigned_learner_ids est stocké en JSON TEXT (liste d'ids),
//   voir 0015_numsal_users.sql — tutorView le parse pour retrouver ses apprenants.
// - Pas de populate() possible en D1 sans JOIN explicite (consigne : aucune colonne
//   référencée n'est jointe) : course/learner sont relus par une requête séparée
//   best-effort, comme dans finance.routes.js (getFinances → activityTitle/Status).
//   Si numsal_courses ou numsal_users n'existe pas encore au moment du déploiement,
//   l'enrichissement est ignoré plutôt que de faire échouer toute la requête.
// - totalLessons / progressPercent ne sont jamais stockés : recalculés à la lecture
//   depuis course.lessons (JSON), exactement comme withProgress() côté Express.
// - roleMiddleware("FORMATEUR", "ADMIN") sur /course/:courseId : le contournement
//   ADMIN (CourseEditor.jsx sert aussi l'admin) est repris tel quel depuis
//   l'Express d'origine.

const enrollmentRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function parseLessonIds(json) {
  try {
    const arr = JSON.parse(json || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function parseLessons(json) {
  try {
    const arr = JSON.parse(json || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function rowToEnrollment(row) {
  if (!row) return null;
  return {
    id: row.id,
    learnerId: row.learner_id,
    courseId: row.course_id,
    enrolledAt: row.enrolled_at,
    lastActivityAt: row.last_activity_at,
    completedLessonIds: parseLessonIds(row.completed_lesson_ids),
  };
}

// Equivalent de withProgress() côté Express : enrichit une ligne d'inscription
// avec totalLessons/progressPercent calculés depuis course.lessons (jamais stockés).
function withProgress(row, course) {
  const enrollment = rowToEnrollment(row);
  const total = course ? parseLessons(course.lessons).length : 0;
  const done = enrollment.completedLessonIds.length;
  return {
    ...enrollment,
    totalLessons: total,
    progressPercent: total ? Math.round((done / total) * 100) : 0,
  };
}

async function getCourseById(c, courseId) {
  try {
    return await c.env.DB.prepare("SELECT * FROM numsal_courses WHERE id = ?").bind(courseId).first();
  } catch (e) {
    console.error("numsal_courses indisponible:", e.message);
    return null;
  }
}

enrollmentRouter.use("*", authMiddleware());

// --- POST /numsal/api/enrollments --- Apprenant : s'inscrire à un cours
enrollmentRouter.post("/", requireRole("APPRENANT"), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { courseId } = body;

    if (!courseId) return c.json({ message: "courseId requis" }, 400);

    const course = await getCourseById(c, courseId);
    if (!course || course.status !== "PUBLISHED") {
      return c.json({ message: "Cours introuvable ou non publié" }, 404);
    }

    if (course.access_mode !== "OPEN") {
      return c.json(
        { message: "Ce programme nécessite une candidature — l'inscription directe n'est pas disponible" },
        400
      );
    }

    const existing = await c.env.DB.prepare(
      "SELECT id FROM numsal_enrollments WHERE learner_id = ? AND course_id = ?"
    )
      .bind(user.id, courseId)
      .first();
    if (existing) {
      return c.json({ message: "Vous êtes déjà inscrit à ce cours" }, 409);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO numsal_enrollments
       (id, learner_id, course_id, enrolled_at, completed_lesson_ids, last_activity_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, user.id, courseId, now, "[]", now, now, now)
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM numsal_enrollments WHERE id = ?").bind(id).first();
    return c.json(withProgress(created, course), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur lors de l'inscription", error: error.message }, 400);
  }
});

// --- GET /numsal/api/enrollments/mine --- Apprenant : mes cours + progression
enrollmentRouter.get("/mine", requireRole("APPRENANT"), async (c) => {
  try {
    const user = c.get("user");
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_enrollments WHERE learner_id = ? ORDER BY last_activity_at DESC"
    )
      .bind(user.id)
      .all();

    const items = [];
    for (const row of results) {
      const course = await getCourseById(c, row.course_id);
      items.push({
        ...withProgress(row, course),
        course: course && {
          id: course.id,
          title: course.title,
          description: course.description,
          coverImageUrl: course.cover_image_url,
        },
      });
    }

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

async function findOwnEnrollment(c, enrollmentId, learnerId) {
  return c.env.DB.prepare("SELECT * FROM numsal_enrollments WHERE id = ? AND learner_id = ?")
    .bind(enrollmentId, learnerId)
    .first();
}

// --- PATCH /numsal/api/enrollments/:id/lessons/:lessonId/complete --- Apprenant
enrollmentRouter.patch("/:id/lessons/:lessonId/complete", requireRole("APPRENANT"), async (c) => {
  try {
    const user = c.get("user");
    const enrollment = await findOwnEnrollment(c, c.req.param("id"), user.id);
    if (!enrollment) return c.json({ message: "Inscription introuvable" }, 404);

    const lessonId = c.req.param("lessonId");
    const completed = parseLessonIds(enrollment.completed_lesson_ids);
    if (!completed.includes(lessonId)) completed.push(lessonId);

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE numsal_enrollments SET completed_lesson_ids = ?, last_activity_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(JSON.stringify(completed), now, now, enrollment.id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM numsal_enrollments WHERE id = ?")
      .bind(enrollment.id)
      .first();
    const course = await getCourseById(c, updated.course_id);
    return c.json(withProgress(updated, course));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /numsal/api/enrollments/:id/lessons/:lessonId/uncomplete --- Apprenant
enrollmentRouter.patch("/:id/lessons/:lessonId/uncomplete", requireRole("APPRENANT"), async (c) => {
  try {
    const user = c.get("user");
    const enrollment = await findOwnEnrollment(c, c.req.param("id"), user.id);
    if (!enrollment) return c.json({ message: "Inscription introuvable" }, 404);

    const lessonId = c.req.param("lessonId");
    const completed = parseLessonIds(enrollment.completed_lesson_ids).filter((id) => id !== lessonId);

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE numsal_enrollments SET completed_lesson_ids = ?, last_activity_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(JSON.stringify(completed), now, now, enrollment.id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM numsal_enrollments WHERE id = ?")
      .bind(enrollment.id)
      .first();
    const course = await getCourseById(c, updated.course_id);
    return c.json(withProgress(updated, course));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /numsal/api/enrollments/course/:courseId --- Formateur propriétaire, ou ADMIN
// (CourseEditor.jsx sert aussi l'admin — même contournement que côté Express d'origine)
enrollmentRouter.get("/course/:courseId", requireRole("FORMATEUR", "ADMIN"), async (c) => {
  try {
    const user = c.get("user");
    const courseId = c.req.param("courseId");

    const course = await getCourseById(c, courseId);
    if (!course || (user.role !== "ADMIN" && course.trainer_id !== user.id)) {
      return c.json({ message: "Cours introuvable" }, 404);
    }

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_enrollments WHERE course_id = ? ORDER BY last_activity_at DESC"
    )
      .bind(courseId)
      .all();

    const items = [];
    for (const row of results) {
      let learner = null;
      try {
        learner = await c.env.DB.prepare("SELECT id, name, email FROM numsal_users WHERE id = ?")
          .bind(row.learner_id)
          .first();
      } catch (e) {
        console.error("numsal_users indisponible:", e.message);
      }
      items.push({ ...withProgress(row, course), learner });
    }

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /numsal/api/enrollments/tutor-view --- Tuteur : progression de mes apprenants assignés
enrollmentRouter.get("/tutor-view", requireRole("TUTEUR"), async (c) => {
  try {
    const user = c.get("user");

    const tutor = await c.env.DB.prepare("SELECT assigned_learner_ids FROM numsal_users WHERE id = ?")
      .bind(user.id)
      .first();

    let learnerIds = [];
    try {
      const parsed = JSON.parse(tutor?.assigned_learner_ids || "[]");
      learnerIds = Array.isArray(parsed) ? parsed : [];
    } catch {
      learnerIds = [];
    }

    const results = [];
    for (const learnerId of learnerIds) {
      const learner = await c.env.DB.prepare("SELECT id, name, email FROM numsal_users WHERE id = ?")
        .bind(learnerId)
        .first();
      if (!learner) continue;

      const { results: enrollments } = await c.env.DB.prepare(
        "SELECT * FROM numsal_enrollments WHERE learner_id = ?"
      )
        .bind(learnerId)
        .all();

      const courses = [];
      for (const row of enrollments) {
        const course = await getCourseById(c, row.course_id);
        courses.push({ ...withProgress(row, course), courseTitle: course?.title });
      }

      results.push({
        learner: { id: learner.id, name: learner.name, email: learner.email },
        courses,
      });
    }

    return c.json({ items: results });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { enrollmentRouter };
