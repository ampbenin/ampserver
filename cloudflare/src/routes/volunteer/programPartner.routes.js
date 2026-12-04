import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/volunteerProgramPartnerController.js + routes/volunteerProgramPartnerRoute.js
// (Express/Mongo). Stockage : Cloudflare D1 (binding "DB").
//
// Hypothèses/simplifications assumées :
// - "volunteer_programs" et "volunteer_applications" sont portées EN PARALLÈLE par un
//   autre agent (migration 0030, pas encore présente au moment de ce portage) : lues ici
//   en IDs bruts TEXT, SANS JOIN, colonnes supposées snake_case (id, title, description,
//   location, start_date, end_date, status, partners_bar_image_url, program_id,
//   applicant_first_name, applicant_last_name, applicant_email, applicant_phone,
//   created_at). Toute requête qui les touche est en best-effort (try/catch, voir
//   finance.routes.js) : si la table n'existe pas encore / schéma différent, on renvoie
//   une valeur par défaut plutôt que de faire échouer toute la route.
// - "volunteers" (progression/statut "Mission validée" par programme) et
//   "volunteer_task_submissions" (tâches approuvées) ne sont couvertes par AUCUNE
//   migration de ce portage ni par celle attendue en 0030 (hors périmètre de cette
//   tâche) : les statistiques qui en dépendent (validatedVolunteers, progressOverTime,
//   totalApprovedTasks) sont donc best-effort elles aussi et retombent sur des valeurs
//   vides/zéro si ces tables sont absentes, plutôt que de bloquer la lecture des
//   informations déjà disponibles (titre du programme, candidatures, commentaires).
// - "volunteer_program_partner_comments" est créée par migration 0031 (ce portage) —
//   seule table strictement nécessaire à ce module et non couverte ailleurs.
// - canReviewProgram (Express, logique d'assignation staff par programme) n'est pas
//   porté : l'accès staff aux commentaires/réponses est simplifié à ADMIN/EDITOR, comme
//   pour le reste des routes staff de ce portage (voir user.routes.js).
// - Upload de logo partenaire (Cloudinary) et génération du PDF de rapport d'impact
//   (pdf-lib) sont HORS PÉRIPHÉRIE de cette tâche (stats/volontaires validés/commentaires
//   en lecture seule) : non portés ici, comme /partner-logo dans user.routes.js (501).
// - Suivi d'activité partenaire (getPartnerActivitySummary/Timeline, partner_activity_logs)
//   non porté : hors périmètre demandé (stats/volontaires/commentaires uniquement).
//
// Candidatures visibles par un partenaire : jamais les rejetées — seulement en attente +
// acceptées (même restriction que le contrôleur Express d'origine).
const PARTNER_VISIBLE_STATUSES = ["PENDING", "ACCEPTED"];

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

/* -------------------- Interne : vérifie que ce partenaire suit bien ce programme -------------------- */
async function assertPartnerAccess(c, userId, programId) {
  const row = await c.env.DB.prepare("SELECT partner_program_ids FROM gestionamp_users WHERE id = ?")
    .bind(userId)
    .first();
  const ids = row?.partner_program_ids ? JSON.parse(row.partner_program_ids) : [];
  return ids.some((id) => String(id) === String(programId));
}

/* -------------------- Interne best-effort : volontaires validés + progression du programme -------------------- */
// "volunteers" / "volunteer_task_submissions" ne sont pas (encore) portées — voir
// commentaire d'en-tête. Toute requête les concernant est entourée de try/catch et
// retombe sur des valeurs vides plutôt que de faire échouer la route.
async function computeProgramStatsBestEffort(c, programId) {
  let totalVolunteers = 0;
  let validatedCount = 0;
  let validatedVolunteers = [];
  let totalApprovedTasks = 0;
  let progressOverTime = [];

  try {
    const { results: volunteers } = await c.env.DB.prepare(
      "SELECT id, nom, prenom, statut FROM volunteers WHERE program_id = ?"
    )
      .bind(programId)
      .all();
    totalVolunteers = volunteers.length;
    validatedVolunteers = volunteers
      .filter((v) => v.statut === "Mission validée")
      .map((v) => ({ volunteerId: v.id, nom: v.nom, prenom: v.prenom }));
    validatedCount = validatedVolunteers.length;
  } catch (error) {
    console.error("volunteers indisponible (best-effort):", error.message);
  }

  try {
    const { results: approved } = await c.env.DB.prepare(
      "SELECT strftime('%Y-%m', reviewed_at) as label, COUNT(*) as count FROM volunteer_task_submissions WHERE program_id = ? AND status = 'APPROVED' AND reviewed_at IS NOT NULL GROUP BY label ORDER BY label"
    )
      .bind(programId)
      .all();
    progressOverTime = approved.map((r) => ({ label: r.label, count: r.count }));
    totalApprovedTasks = approved.reduce((sum, r) => sum + r.count, 0);
  } catch (error) {
    console.error("volunteer_task_submissions indisponible (best-effort):", error.message);
  }

  return {
    stats: {
      totalVolunteers,
      validatedVolunteers: validatedCount,
      percentValidated: totalVolunteers > 0 ? Math.round((validatedCount / totalVolunteers) * 100) : 0,
      totalApprovedTasks,
    },
    validatedVolunteers,
    progressOverTime,
  };
}

const programPartnerRouter = new Hono();
programPartnerRouter.use("*", authMiddleware());

// --- GET /volunteer/partner/my-programs --- PARTENAIRE
programPartnerRouter.get("/my-programs", requireRole("PARTENAIRE"), async (c) => {
  try {
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT partner_program_ids FROM gestionamp_users WHERE id = ?")
      .bind(user.id)
      .first();
    const ids = row?.partner_program_ids ? JSON.parse(row.partner_program_ids) : [];
    if (ids.length === 0) return c.json({ items: [] });

    const placeholders = ids.map(() => "?").join(",");
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, location, start_date, end_date, status FROM volunteer_programs WHERE id IN (${placeholders})`
    )
      .bind(...ids)
      .all();

    return c.json({
      items: results.map((p) => ({
        id: p.id,
        title: p.title,
        location: p.location,
        startDate: p.start_date,
        endDate: p.end_date,
        status: p.status,
      })),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /volunteer/partner/programs/:programId/stats --- PARTENAIRE
programPartnerRouter.get("/programs/:programId/stats", requireRole("PARTENAIRE"), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");
    if (!(await assertPartnerAccess(c, user.id, programId))) {
      return c.json({ message: "Vous ne suivez pas ce programme" }, 403);
    }

    const program = await c.env.DB.prepare(
      "SELECT title, description, location, start_date, end_date, application_form, partners_bar_image_url FROM volunteer_programs WHERE id = ?"
    )
      .bind(programId)
      .first();
    if (!program) return c.json({ message: "Programme introuvable" }, 404);

    let applicationFormFields = [];
    try {
      applicationFormFields = program.application_form ? JSON.parse(program.application_form)?.fields || [] : [];
    } catch {
      applicationFormFields = [];
    }

    const snapshot = await computeProgramStatsBestEffort(c, programId);

    return c.json({
      program: {
        title: program.title,
        description: program.description,
        location: program.location,
        startDate: program.start_date,
        endDate: program.end_date,
        applicationFormFields,
        partnersBarImageUrl: program.partners_bar_image_url || null,
      },
      stats: snapshot.stats,
      validatedVolunteers: snapshot.validatedVolunteers,
      progressOverTime: snapshot.progressOverTime,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /volunteer/partner/programs/:programId/applications --- PARTENAIRE, lecture seule
// Jamais les candidatures rejetées, jamais d'action (accept/reject/delete) exposée ici.
programPartnerRouter.get("/programs/:programId/applications", requireRole("PARTENAIRE"), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");
    if (!(await assertPartnerAccess(c, user.id, programId))) {
      return c.json({ message: "Vous ne suivez pas ce programme" }, 403);
    }

    const statusParam = c.req.query("status");
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(c.req.query("limit") || "20", 10) || 20));

    const allowedStatuses =
      statusParam && PARTNER_VISIBLE_STATUSES.includes(statusParam) ? [statusParam] : PARTNER_VISIBLE_STATUSES;
    const statusPlaceholders = allowedStatuses.map(() => "?").join(",");

    try {
      const countRow = await c.env.DB.prepare(
        `SELECT COUNT(*) as count FROM volunteer_applications WHERE program_id = ? AND status IN (${statusPlaceholders})`
      )
        .bind(programId, ...allowedStatuses)
        .first();
      const total = countRow?.count || 0;

      const { results } = await c.env.DB.prepare(
        `SELECT id, applicant_first_name, applicant_last_name, applicant_email, applicant_phone, status, created_at
         FROM volunteer_applications WHERE program_id = ? AND status IN (${statusPlaceholders})
         ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
        .bind(programId, ...allowedStatuses, limit, (page - 1) * limit)
        .all();

      return c.json({
        items: results.map((a) => ({
          id: a.id,
          applicantFirstName: a.applicant_first_name,
          applicantLastName: a.applicant_last_name,
          applicantEmail: a.applicant_email,
          applicantPhone: a.applicant_phone,
          status: a.status,
          createdAt: a.created_at,
        })),
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    } catch (error) {
      // volunteer_applications pas encore portée (migration 0030 en parallèle) : best-effort.
      console.error("volunteer_applications indisponible (best-effort):", error.message);
      return c.json({ items: [], total: 0, page, totalPages: 1 });
    }
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /volunteer/partner/programs/:programId/my-comments --- PARTENAIRE
programPartnerRouter.get("/programs/:programId/my-comments", requireRole("PARTENAIRE"), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");
    if (!(await assertPartnerAccess(c, user.id, programId))) {
      return c.json({ message: "Vous ne suivez pas ce programme" }, 403);
    }

    const { results } = await c.env.DB.prepare(
      "SELECT id, text, reply, replied_at, created_at FROM volunteer_program_partner_comments WHERE program_id = ? AND partner_id = ? ORDER BY created_at DESC"
    )
      .bind(programId, user.id)
      .all();

    return c.json({
      items: results.map((row) => ({
        id: row.id,
        _id: row.id,
        text: row.text,
        createdAt: row.created_at,
        reply: row.reply,
        repliedAt: row.replied_at,
      })),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /volunteer/partner/programs/:programId/comments --- PARTENAIRE
programPartnerRouter.post("/programs/:programId/comments", requireRole("PARTENAIRE"), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");
    const body = await c.req.json().catch(() => ({}));
    const text = (body.text || "").trim();
    if (!text) return c.json({ message: "Le commentaire ne peut pas être vide" }, 400);
    if (!(await assertPartnerAccess(c, user.id, programId))) {
      return c.json({ message: "Vous ne suivez pas ce programme" }, 403);
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "INSERT INTO volunteer_program_partner_comments (id, program_id, partner_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(genId(), programId, user.id, text, now, now)
      .run();

    return c.json({ message: "Commentaire envoyé" }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /volunteer/partner/programs/:programId/comments --- Staff (ADMIN/EDITOR)
programPartnerRouter.get("/programs/:programId/comments", requireRole("ADMIN", "EDITOR"), async (c) => {
  try {
    const programId = c.req.param("programId");
    const program = await c.env.DB.prepare("SELECT id FROM volunteer_programs WHERE id = ?").bind(programId).first();
    if (!program) return c.json({ message: "Programme introuvable" }, 404);

    const { results: comments } = await c.env.DB.prepare(
      "SELECT id, partner_id, text, reply, replied_at, created_at FROM volunteer_program_partner_comments WHERE program_id = ? ORDER BY created_at DESC"
    )
      .bind(programId)
      .all();

    const partnerIds = [...new Set(comments.map((c2) => c2.partner_id))];
    let partnerById = new Map();
    if (partnerIds.length > 0) {
      const placeholders = partnerIds.map(() => "?").join(",");
      const { results: partners } = await c.env.DB.prepare(
        `SELECT id, name, email FROM gestionamp_users WHERE id IN (${placeholders})`
      )
        .bind(...partnerIds)
        .all();
      partnerById = new Map(partners.map((p) => [p.id, p]));
    }

    return c.json({
      items: comments.map((row) => ({
        id: row.id,
        _id: row.id,
        text: row.text,
        createdAt: row.created_at,
        partnerName: partnerById.get(row.partner_id)?.name || "Partenaire",
        partnerEmail: partnerById.get(row.partner_id)?.email || "",
        reply: row.reply,
        repliedAt: row.replied_at,
      })),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /volunteer/partner/comments/:commentId/reply --- Staff (ADMIN/EDITOR)
programPartnerRouter.patch("/comments/:commentId/reply", requireRole("ADMIN", "EDITOR"), async (c) => {
  try {
    const commentId = c.req.param("commentId");
    const body = await c.req.json().catch(() => ({}));
    const reply = (body.reply || "").trim();
    if (!reply) return c.json({ message: "La réponse ne peut pas être vide" }, 400);

    const user = c.get("user");
    const comment = await c.env.DB.prepare("SELECT id FROM volunteer_program_partner_comments WHERE id = ?")
      .bind(commentId)
      .first();
    if (!comment) return c.json({ message: "Commentaire introuvable" }, 404);

    await c.env.DB.prepare(
      "UPDATE volunteer_program_partner_comments SET reply = ?, replied_at = ?, replied_by = ?, updated_at = ? WHERE id = ?"
    )
      .bind(reply, new Date().toISOString(), user.id, new Date().toISOString(), commentId)
      .run();

    return c.json({ message: "Réponse envoyée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

const volunteerProgramPartnerRouter = programPartnerRouter;
export { volunteerProgramPartnerRouter };
