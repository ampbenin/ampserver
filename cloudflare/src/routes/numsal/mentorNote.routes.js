import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de routes/numsal/mentorNoteRoutes.js + controllers/numsal/mentorNoteController.js
// (Express). Un tuteur laisse des notes/encouragements pour ses apprenants assignés —
// append-only en MVP (pas d'édition), lecture aussi ouverte à l'ADMIN pour supervision.
// Stockage : Cloudflare D1, table "numsal_mentor_notes" (voir migration 0024).
// tutor_id / learner_id : IDs bruts TEXT vers numsal_users, sans JOIN — la vérification
// d'assignation lit directement assigned_learner_ids (JSON) sur la table numsal_users.
const mentorNoteRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

async function isAssignedToTutor(c, tutorId, learnerId) {
  const tutor = await c.env.DB.prepare("SELECT assigned_learner_ids FROM numsal_users WHERE id = ?")
    .bind(tutorId)
    .first();
  if (!tutor?.assigned_learner_ids) return false;
  try {
    const ids = JSON.parse(tutor.assigned_learner_ids);
    return Array.isArray(ids) && ids.some((id) => String(id) === String(learnerId));
  } catch {
    return false;
  }
}

mentorNoteRouter.use("*", authMiddleware());

// --- Tuteur : POST / (addNote) ---
mentorNoteRouter.post("/", requireRole("TUTEUR"), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { learnerId, note } = body;

    if (!learnerId || !note) {
      return c.json({ message: "learnerId et note requis" }, 400);
    }

    const assigned = await isAssignedToTutor(c, user.id, learnerId);
    if (!assigned) {
      return c.json({ message: "Cet apprenant ne vous est pas assigné" }, 403);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      "INSERT INTO numsal_mentor_notes (id, tutor_id, learner_id, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(id, user.id, learnerId, note, now, now)
      .run();

    return c.json({ id, tutorId: user.id, learnerId, note, createdAt: now, updatedAt: now }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Tuteur (ou ADMIN) : GET /learner/:learnerId (listNotesForLearner) ---
mentorNoteRouter.get("/learner/:learnerId", requireRole("TUTEUR", "ADMIN"), async (c) => {
  try {
    const user = c.get("user");
    const learnerId = c.req.param("learnerId");

    if (user.role === "TUTEUR") {
      const assigned = await isAssignedToTutor(c, user.id, learnerId);
      if (!assigned) {
        return c.json({ message: "Cet apprenant ne vous est pas assigné" }, 403);
      }
    }

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_mentor_notes WHERE learner_id = ? ORDER BY created_at DESC"
    )
      .bind(learnerId)
      .all();

    return c.json({ items: results.map((row) => ({ ...row, _id: row.id })) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { mentorNoteRouter };
