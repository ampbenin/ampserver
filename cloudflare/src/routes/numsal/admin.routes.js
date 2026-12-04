import { Hono } from "hono";
import bcrypt from "bcryptjs";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/numsal/adminController.js + routes/numsal/adminRoutes.js
// (Express/Mongoose). Stockage : Cloudflare D1 (binding "DB"), table "numsal_users"
// (créée par un autre agent, migration 0020_numsal_users.sql — colonnes : id, name,
// email, password, role, phone, bio, assigned_learner_ids JSON TEXT,
// must_change_password, is_active, password_reset_token_hash, password_reset_expires,
// created_at, updated_at).
//
// HYPOTHÈSES / PÉRIMÈTRE : le contrôleur Express référence aussi NumsalCourse,
// NumsalApplication et NumsalEnrollment (stats globales, suppression en cascade
// d'un FORMATEUR/TUTEUR avec transfert vers un remplaçant, liste des programmes
// pour l'affectation des tuteurs). Ces tables (probablement "numsal_courses",
// "numsal_applications", "numsal_enrollments") sont portées par d'autres agents
// en parallèle et n'existent pas forcément encore au moment de ce portage.
// Pour ne pas casser le déploiement : tout ce qui touche ces tables est fait en
// best-effort (SELECT direct sans JOIN, IDs bruts en TEXT) et encapsulé dans des
// try/catch qui dégradent gracieusement (valeurs à 0 / tableaux vides / message
// explicite) si la table n'existe pas encore. À réviser une fois ces tables
// confirmées en prod — voir TODO ci-dessous.
//
// closeExpiredCourses() (appelé dans listAllCourses côté Express pour fermer les
// programmes dont la date limite de candidature est dépassée) n'est pas porté ici :
// dépend du module courseController, hors périmètre de cette tâche. TODO futur.

const numsalAdminRouter = new Hono();

numsalAdminRouter.use("*", authMiddleware());
numsalAdminRouter.use("*", requireRole("ADMIN"));

const STAFF_ROLES = ["FORMATEUR", "TUTEUR"];

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToUser(row) {
  if (!row) return null;
  const {
    password,
    password_reset_token_hash,
    password_reset_expires,
    assigned_learner_ids,
    ...rest
  } = row;
  return {
    ...rest,
    _id: row.id,
    assignedLearnerIds: assigned_learner_ids ? JSON.parse(assigned_learner_ids) : [],
  };
}

// Les comptes ADMIN ne sont volontairement pas gérables depuis ce panneau
// (modification/blocage/suppression/réinitialisation) — comme côté Express.
function assertManageableRole(user) {
  if (user.role === "ADMIN") {
    return "Les comptes administrateurs ne sont pas gérables depuis ce panneau";
  }
  return null;
}

// Best-effort : ne fait pas échouer la requête si la table référencée n'existe
// pas encore (portage en parallèle par un autre agent).
async function safeAll(db, sql, ...binds) {
  try {
    const { results } = await db.prepare(sql).bind(...binds).all();
    return results || [];
  } catch {
    return [];
  }
}

async function safeCount(db, sql, ...binds) {
  try {
    const row = await db.prepare(sql).bind(...binds).first();
    return row ? Object.values(row)[0] : 0;
  } catch {
    return 0;
  }
}

// --- GET /numsal/api/admin/stats ---
numsalAdminRouter.get("/stats", async (c) => {
  try {
    const db = c.env.DB;

    const [apprenants, formateurs, tuteurs] = await Promise.all([
      safeCount(db, "SELECT COUNT(*) as n FROM numsal_users WHERE role = 'APPRENANT'"),
      safeCount(db, "SELECT COUNT(*) as n FROM numsal_users WHERE role = 'FORMATEUR'"),
      safeCount(db, "SELECT COUNT(*) as n FROM numsal_users WHERE role = 'TUTEUR'"),
    ]);

    // Tables hors périmètre de ce portage (voir commentaire d'en-tête) — 0 si absentes.
    const [totalCourses, publishedCourses, pendingApplications] = await Promise.all([
      safeCount(db, "SELECT COUNT(*) as n FROM numsal_courses"),
      safeCount(db, "SELECT COUNT(*) as n FROM numsal_courses WHERE status = 'PUBLISHED'"),
      safeCount(db, "SELECT COUNT(*) as n FROM numsal_applications WHERE status = 'PENDING'"),
    ]);

    return c.json({ apprenants, formateurs, tuteurs, totalCourses, publishedCourses, pendingApplications });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /numsal/api/admin/users --- créer un compte FORMATEUR ou TUTEUR
numsalAdminRouter.post("/users", async (c) => {
  try {
    const db = c.env.DB;
    const body = await c.req.json().catch(() => ({}));
    const { name, email, password, role } = body;

    if (!STAFF_ROLES.includes(role)) {
      return c.json({ message: "Seuls les rôles FORMATEUR et TUTEUR peuvent être créés ici" }, 400);
    }
    if (!name || !email || !password) {
      return c.json({ message: "Nom, email et mot de passe requis" }, 400);
    }

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await db.prepare("SELECT id FROM numsal_users WHERE email = ?").bind(normalizedEmail).first();
    if (existing) {
      return c.json({ message: "Un compte existe déjà avec cet email" }, 409);
    }

    const id = genId();
    const hashed = await bcrypt.hash(password, 10);
    const now = new Date().toISOString();

    await db
      .prepare(
        `INSERT INTO numsal_users
         (id, name, email, password, role, phone, bio, assigned_learner_ids, must_change_password, is_active, password_reset_token_hash, password_reset_expires, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', '', '[]', 1, 1, NULL, NULL, ?, ?)`
      )
      .bind(id, name, normalizedEmail, hashed, role, now, now)
      .run();

    return c.json(
      { message: "Compte créé avec succès", user: { id, name, email: normalizedEmail, role } },
      201
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /numsal/api/admin/users?role=TUTEUR ---
numsalAdminRouter.get("/users", async (c) => {
  try {
    const db = c.env.DB;
    const role = c.req.query("role");

    const results = role
      ? await safeAll(db, "SELECT * FROM numsal_users WHERE role = ? ORDER BY created_at DESC", role)
      : await safeAll(db, "SELECT * FROM numsal_users ORDER BY created_at DESC");

    // Pas de JOIN disponible (assigned_learner_ids est une liste d'IDs bruts) :
    // le populate("assignedLearnerIds", "name email") de Mongoose n'est pas porté
    // ici — le front recevra des IDs, pas des objets {name, email}, pour ce champ.
    return c.json(results.map(rowToUser));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /numsal/api/admin/users/:id/status ---
numsalAdminRouter.patch("/users/:id/status", async (c) => {
  try {
    const db = c.env.DB;
    const id = c.req.param("id");
    const authUser = c.get("user");

    const user = await db.prepare("SELECT * FROM numsal_users WHERE id = ?").bind(id).first();
    if (!user) return c.json({ message: "Utilisateur introuvable" }, 404);

    const roleError = assertManageableRole(user);
    if (roleError) return c.json({ message: roleError }, 400);

    if (String(user.id) === String(authUser.id)) {
      return c.json({ message: "Impossible de modifier son propre statut" }, 400);
    }

    const nextActive = user.is_active ? 0 : 1;
    await db
      .prepare("UPDATE numsal_users SET is_active = ?, updated_at = ? WHERE id = ?")
      .bind(nextActive, new Date().toISOString(), id)
      .run();

    return c.json({ message: `Compte ${nextActive ? "activé" : "désactivé"} avec succès` });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /numsal/api/admin/users/:id --- modifier nom/email (pas le rôle)
numsalAdminRouter.patch("/users/:id", async (c) => {
  try {
    const db = c.env.DB;
    const id = c.req.param("id");

    const user = await db.prepare("SELECT * FROM numsal_users WHERE id = ?").bind(id).first();
    if (!user) return c.json({ message: "Compte introuvable" }, 404);

    const roleError = assertManageableRole(user);
    if (roleError) return c.json({ message: roleError }, 400);

    const body = await c.req.json().catch(() => ({}));
    const { name, email } = body;

    let nextEmail = user.email;
    if (email !== undefined) {
      const normalized = email.toLowerCase().trim();
      if (normalized !== user.email) {
        const existing = await db.prepare("SELECT id FROM numsal_users WHERE email = ? AND id != ?").bind(normalized, id).first();
        if (existing) return c.json({ message: "Un autre compte utilise déjà cet email" }, 409);
        nextEmail = normalized;
      }
    }

    const nextName = name !== undefined ? name : user.name;
    const now = new Date().toISOString();

    await db
      .prepare("UPDATE numsal_users SET name = ?, email = ?, updated_at = ? WHERE id = ?")
      .bind(nextName, nextEmail, now, id)
      .run();

    return c.json({
      message: "Compte mis à jour avec succès",
      user: { id, name: nextName, email: nextEmail, role: user.role },
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /numsal/api/admin/users/:id/reset-password ---
numsalAdminRouter.post("/users/:id/reset-password", async (c) => {
  try {
    const db = c.env.DB;
    const id = c.req.param("id");

    const user = await db.prepare("SELECT * FROM numsal_users WHERE id = ?").bind(id).first();
    if (!user) return c.json({ message: "Compte introuvable" }, 404);

    const roleError = assertManageableRole(user);
    if (roleError) return c.json({ message: roleError }, 400);

    const tempPassword = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const hashed = await bcrypt.hash(tempPassword, 10);
    const now = new Date().toISOString();

    await db
      .prepare("UPDATE numsal_users SET password = ?, must_change_password = 1, updated_at = ? WHERE id = ?")
      .bind(hashed, now, id)
      .run();

    return c.json({ message: "Mot de passe réinitialisé avec succès", tempPassword });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /numsal/api/admin/users/:id ---
// Suppression en cascade (transfert vers remplaçant pour FORMATEUR/TUTEUR,
// nettoyage des inscriptions pour APPRENANT). Les tables numsal_courses /
// numsal_enrollments étant hors périmètre (portées ailleurs), ces étapes sont
// en best-effort : si la table n'existe pas encore, on saute l'étape plutôt
// que d'échouer toute la suppression. À revalider une fois ces tables en place.
numsalAdminRouter.delete("/users/:id", async (c) => {
  try {
    const db = c.env.DB;
    const id = c.req.param("id");

    const user = await db.prepare("SELECT * FROM numsal_users WHERE id = ?").bind(id).first();
    if (!user) return c.json({ message: "Compte introuvable" }, 404);

    const roleError = assertManageableRole(user);
    if (roleError) return c.json({ message: roleError }, 400);

    const body = await c.req.json().catch(() => ({}));
    const { replacementUserId } = body;

    if (user.role === "FORMATEUR") {
      const ownedCourses = await safeAll(db, "SELECT id, title FROM numsal_courses WHERE trainer_id = ?", id);

      if (ownedCourses.length > 0) {
        if (!replacementUserId) {
          return c.json(
            {
              message: `Ce formateur est responsable de ${ownedCourses.length} programme(s). Choisissez un formateur de remplacement avant de supprimer ce compte.`,
              requiresReplacement: true,
              replacementRole: "FORMATEUR",
              courses: ownedCourses.map((course) => ({ id: course.id, title: course.title })),
            },
            409
          );
        }
        if (replacementUserId === id) {
          return c.json({ message: "Le remplaçant doit être un compte différent" }, 400);
        }
        const replacement = await db
          .prepare("SELECT * FROM numsal_users WHERE id = ? AND role = 'FORMATEUR' AND is_active = 1")
          .bind(replacementUserId)
          .first();
        if (!replacement) {
          return c.json({ message: "Formateur de remplacement introuvable ou inactif" }, 400);
        }
        try {
          await db
            .prepare("UPDATE numsal_courses SET trainer_id = ? WHERE trainer_id = ?")
            .bind(replacement.id, id)
            .run();
        } catch {
          // Table numsal_courses pas encore disponible — ignoré volontairement.
        }
      }
    }

    if (user.role === "TUTEUR") {
      // tutor_ids attendu en JSON TEXT (liste d'IDs bruts) sur numsal_courses,
      // par analogie avec assigned_learner_ids — hypothèse non confirmée.
      const assignedLearnerIds = user.assigned_learner_ids ? JSON.parse(user.assigned_learner_ids) : [];
      const tutoredCourses = await safeAll(db, "SELECT id, tutor_ids FROM numsal_courses WHERE tutor_ids LIKE ?", `%${id}%`);

      if (tutoredCourses.length > 0 || assignedLearnerIds.length > 0) {
        if (!replacementUserId) {
          return c.json(
            {
              message: `Ce tuteur suit ${assignedLearnerIds.length} apprenant(s) et/ou évalue ${tutoredCourses.length} programme(s). Choisissez un tuteur de remplacement avant de supprimer ce compte.`,
              requiresReplacement: true,
              replacementRole: "TUTEUR",
              courseCount: tutoredCourses.length,
              assignedLearnerCount: assignedLearnerIds.length,
            },
            409
          );
        }
        if (replacementUserId === id) {
          return c.json({ message: "Le remplaçant doit être un compte différent" }, 400);
        }
        const replacement = await db
          .prepare("SELECT * FROM numsal_users WHERE id = ? AND role = 'TUTEUR' AND is_active = 1")
          .bind(replacementUserId)
          .first();
        if (!replacement) {
          return c.json({ message: "Tuteur de remplacement introuvable ou inactif" }, 400);
        }

        const replacementLearnerIds = replacement.assigned_learner_ids ? JSON.parse(replacement.assigned_learner_ids) : [];
        const mergedLearnerIds = Array.from(new Set([...replacementLearnerIds, ...assignedLearnerIds]));
        await db
          .prepare("UPDATE numsal_users SET assigned_learner_ids = ?, updated_at = ? WHERE id = ?")
          .bind(JSON.stringify(mergedLearnerIds), new Date().toISOString(), replacement.id)
          .run();

        for (const course of tutoredCourses) {
          try {
            const currentTutorIds = course.tutor_ids ? JSON.parse(course.tutor_ids) : [];
            const nextTutorIds = Array.from(new Set([...currentTutorIds.filter((t) => t !== id), replacement.id]));
            await db
              .prepare("UPDATE numsal_courses SET tutor_ids = ? WHERE id = ?")
              .bind(JSON.stringify(nextTutorIds), course.id)
              .run();
          } catch {
            // Table numsal_courses pas encore disponible — ignoré volontairement.
          }
        }
      }
    }

    if (user.role === "APPRENANT") {
      try {
        await db.prepare("DELETE FROM numsal_enrollments WHERE learner_id = ?").bind(id).run();
      } catch {
        // Table numsal_enrollments pas encore disponible — ignoré volontairement.
      }

      // Retrait de cet apprenant des listes assigned_learner_ids de tous les tuteurs.
      const tutors = await safeAll(db, "SELECT id, assigned_learner_ids FROM numsal_users WHERE role = 'TUTEUR'");
      for (const tutor of tutors) {
        const learnerIds = tutor.assigned_learner_ids ? JSON.parse(tutor.assigned_learner_ids) : [];
        if (learnerIds.includes(id)) {
          await db
            .prepare("UPDATE numsal_users SET assigned_learner_ids = ?, updated_at = ? WHERE id = ?")
            .bind(JSON.stringify(learnerIds.filter((lid) => lid !== id)), new Date().toISOString(), tutor.id)
            .run();
        }
      }
    }

    await db.prepare("DELETE FROM numsal_users WHERE id = ?").bind(id).run();

    return c.json({ message: "Compte supprimé avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /numsal/api/admin/tutors/:id/assign-learners ---
numsalAdminRouter.patch("/tutors/:id/assign-learners", async (c) => {
  try {
    const db = c.env.DB;
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { learnerIds } = body;

    if (!Array.isArray(learnerIds)) {
      return c.json({ message: "learnerIds doit être un tableau" }, 400);
    }

    const tutor = await db.prepare("SELECT * FROM numsal_users WHERE id = ? AND role = 'TUTEUR'").bind(id).first();
    if (!tutor) return c.json({ message: "Tuteur introuvable" }, 404);

    if (learnerIds.length > 0) {
      const placeholders = learnerIds.map(() => "?").join(",");
      const { count } = await db
        .prepare(`SELECT COUNT(*) as count FROM numsal_users WHERE role = 'APPRENANT' AND id IN (${placeholders})`)
        .bind(...learnerIds)
        .first();
      if (count !== learnerIds.length) {
        return c.json({ message: "Un ou plusieurs identifiants ne correspondent pas à des apprenants" }, 400);
      }
    }

    await db
      .prepare("UPDATE numsal_users SET assigned_learner_ids = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(learnerIds), new Date().toISOString(), id)
      .run();

    return c.json({ message: "Affectation mise à jour avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /numsal/api/admin/courses ---
// Table numsal_courses hors périmètre de ce portage (portée par un autre agent) :
// best-effort, sans JOIN (trainer_id/tutor_ids restent des IDs bruts, pas
// résolus en {name, email} comme le populate() Mongoose côté Express).
// closeExpiredCourses() non porté ici (dépendance courseController hors périmètre).
numsalAdminRouter.get("/courses", async (c) => {
  try {
    const db = c.env.DB;
    const results = await safeAll(
      db,
      "SELECT id, title, status, modality, access_mode, trainer_id, tutor_ids, featured_on_home, duration, application_deadline FROM numsal_courses ORDER BY created_at DESC"
    );
    return c.json(
      results.map((row) => ({
        ...row,
        _id: row.id,
        tutorIds: row.tutor_ids ? JSON.parse(row.tutor_ids) : [],
      }))
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /numsal/api/admin/courses/:id/assign-tutors ---
numsalAdminRouter.patch("/courses/:id/assign-tutors", async (c) => {
  try {
    const db = c.env.DB;
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { tutorIds } = body;

    if (!Array.isArray(tutorIds)) {
      return c.json({ message: "tutorIds doit être un tableau" }, 400);
    }

    let course;
    try {
      course = await db.prepare("SELECT * FROM numsal_courses WHERE id = ?").bind(id).first();
    } catch {
      return c.json({ message: "Programme introuvable (table numsal_courses indisponible)" }, 404);
    }
    if (!course) return c.json({ message: "Programme introuvable" }, 404);

    if (tutorIds.length > 0) {
      const placeholders = tutorIds.map(() => "?").join(",");
      const { count } = await db
        .prepare(`SELECT COUNT(*) as count FROM numsal_users WHERE role = 'TUTEUR' AND id IN (${placeholders})`)
        .bind(...tutorIds)
        .first();
      if (count !== tutorIds.length) {
        return c.json({ message: "Un ou plusieurs identifiants ne correspondent pas à des tuteurs" }, 400);
      }
    }

    await db
      .prepare("UPDATE numsal_courses SET tutor_ids = ? WHERE id = ?")
      .bind(JSON.stringify(tutorIds), id)
      .run();

    return c.json({ message: "Affectation mise à jour avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { numsalAdminRouter };
