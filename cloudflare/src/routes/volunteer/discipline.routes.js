import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port du module "Discipline & sanctions des volontaires" (Express:
// controllers/volunteerDisciplineController.js, routes/volunteerDisciplineRoute.js,
// models/volunteerReport.js, models/volunteerSanction.js, models/blacklistedVolunteer.js)
// vers Cloudflare D1 (migration 0032_volunteer_discipline.sql : volunteer_reports,
// volunteer_sanctions, blacklisted_volunteers).
//
// volunteer_programs / volunteer_applications / volunteers sont portées EN PARALLÈLE
// par d'autres agents (migrations 0026/0030 et consorts) : toute lecture dans ces
// tables ici est en IDs bruts TEXT, SANS JOIN, et enveloppée en try/catch — si la
// table/colonne attendue n'existe pas encore (portage concurrent pas fini), la
// fonction correspondante échoue proprement (403/404) plutôt que de planter.
//
// Emails : appel HTTP direct à l'API Resend (pas de SDK npm), même pattern que
// sendResendEmail dans auth.routes.js / user.routes.js. c.env.RESEND_API_KEY attendu.
// Chaque sanction ne vise qu'UN seul volontaire → pas de destinataires multiples ici,
// donc pas de risque de fuite d'adresses façon badgeCampaign.routes.js (un seul `to`).

const volunteerDisciplineRouter = new Hono();

const newId = () => crypto.randomUUID().replace(/-/g, "");
const nowIso = () => new Date().toISOString();

const RESEND_FROM = "VOLONTAIRE AMP BENIN <candidatures@ampbenin.org>";

async function sendResendEmail(c, { to, subject, text, html }) {
  try {
    return await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: RESEND_FROM, to, subject, text, html }),
    });
  } catch (mailError) {
    console.error("❌ Erreur envoi email discipline volontaire:", mailError.message);
    return null;
  }
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function brandedHtml(title, bodyHtml) {
  return [
    `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;">`,
    `<p style="color:#1B4332;font-weight:bold;">AMP BÉNIN — Volontariat</p>`,
    `<h2>${escapeHtml(title)}</h2>`,
    bodyHtml,
    `<p style="color:#888;font-size:12px;">AMP BÉNIN — Programme de volontariat · Ceci est un message automatique.</p>`,
    `</div>`,
  ].join("");
}

async function sendWarningEmail(c, volunteer, reason) {
  await sendResendEmail(c, {
    to: volunteer.email,
    subject: "Avertissement — AMP BÉNIN Volontariat",
    text: `Bonjour ${volunteer.prenom} ${volunteer.nom},\n\nVous recevez un avertissement de la part de l'équipe AMP BÉNIN :\n${reason}\n\nMerci de veiller au respect des règles du volontariat AMP BÉNIN.`,
    html: brandedHtml("Avertissement", [
      `<p>Bonjour ${escapeHtml(volunteer.prenom)} ${escapeHtml(volunteer.nom)},</p>`,
      `<p>Vous recevez un avertissement de la part de l'équipe AMP BÉNIN :</p>`,
      `<p style="background:#FDF4E7;padding:12px 16px;border-radius:8px;">${escapeHtml(reason)}</p>`,
      `<p>Merci de veiller au respect des règles du volontariat AMP BÉNIN.</p>`,
    ].join("")),
  });
}

async function sendSuspensionEmail(c, volunteer, reason, suspendedUntil) {
  const dateStr = suspendedUntil ? new Date(suspendedUntil).toLocaleDateString("fr-FR") : null;
  await sendResendEmail(c, {
    to: volunteer.email,
    subject: "Suspension de votre compte — AMP BÉNIN Volontariat",
    text: `Bonjour ${volunteer.prenom} ${volunteer.nom},\n\nVotre compte volontaire AMP BÉNIN est suspendu${dateStr ? ` jusqu'au ${dateStr}` : ""}.\nMotif : ${reason}\n\nVous pourrez vous reconnecter normalement à l'issue de cette période.`,
    html: brandedHtml("Compte suspendu", [
      `<p>Bonjour ${escapeHtml(volunteer.prenom)} ${escapeHtml(volunteer.nom)},</p>`,
      `<p>Votre compte volontaire AMP BÉNIN est suspendu${dateStr ? ` jusqu'au <strong>${escapeHtml(dateStr)}</strong>` : ""}.</p>`,
      `<p><strong>Motif :</strong> ${escapeHtml(reason)}</p>`,
      `<p>Vous pourrez vous reconnecter normalement à l'issue de cette période.</p>`,
    ].join("")),
  });
}

async function sendBanEmail(c, volunteer, reason) {
  await sendResendEmail(c, {
    to: volunteer.email,
    subject: "Exclusion définitive — AMP BÉNIN Volontariat",
    text: `Bonjour ${volunteer.prenom} ${volunteer.nom},\n\nVotre compte volontaire AMP BÉNIN a été définitivement exclu du programme.\nMotif : ${reason}`,
    html: brandedHtml("Exclusion définitive", [
      `<p>Bonjour ${escapeHtml(volunteer.prenom)} ${escapeHtml(volunteer.nom)},</p>`,
      `<p>Votre compte volontaire AMP BÉNIN a été <strong>définitivement exclu</strong> du programme.</p>`,
      `<p><strong>Motif :</strong> ${escapeHtml(reason)}</p>`,
    ].join("")),
  });
}

/* -------------------- Interne : qui peut signaler quel volontaire -------------------- */
/* ADMIN/EDITOR → toujours. SUPERVISEUR → seulement les volontaires de son
   sous-ensemble affecté sur CE programme (reviewer_scopes du programme,
   best-effort : si la lecture échoue — portage concurrent de
   volunteer_programs pas fini —, l'accès est refusé). PARTENAIRE →
   seulement s'il suit ce programme (partner_program_ids côté
   gestionamp_users) ET que le volontaire apparaît dans une candidature
   PENDING/ACCEPTED de ce programme (vérification allégée côté Workers :
   pas de "Mission validée" à ce stade, faute d'accès fiable au statut de
   mission du volontaire depuis ce portage). */
async function canReportVolunteer(c, program, volunteerId, user, { application } = {}) {
  if (!program) return false;
  if (user.role === "ADMIN" || user.role === "EDITOR") return true;

  if (user.role === "SUPERVISEUR") {
    try {
      const scopes = JSON.parse(program.reviewer_scopes || "[]");
      const mine = scopes.find((s) => String(s.userId) === String(user.id || user.sub));
      if (!mine) return false;
      if (!Array.isArray(mine.volunteerIds)) return false;
      return mine.volunteerIds.some((id) => String(id) === String(volunteerId));
    } catch (error) {
      console.error("canReportVolunteer (SUPERVISEUR) :", error.message);
      return false;
    }
  }

  if (user.role === "PARTENAIRE") {
    try {
      const userRow = await c.env.DB.prepare("SELECT partner_program_ids FROM gestionamp_users WHERE id = ?")
        .bind(user.id || user.sub)
        .first();
      const partnerProgramIds = userRow ? JSON.parse(userRow.partner_program_ids || "[]") : [];
      if (!partnerProgramIds.some((id) => String(id) === String(program.id))) return false;

      if (application) return ["PENDING", "ACCEPTED"].includes(application.status);

      const appRow = await c.env.DB.prepare(
        "SELECT status FROM volunteer_applications WHERE program_id = ? AND volunteer_id = ? ORDER BY created_at DESC LIMIT 1"
      )
        .bind(program.id, volunteerId)
        .first();
      return !!appRow && ["PENDING", "ACCEPTED"].includes(appRow.status);
    } catch (error) {
      console.error("canReportVolunteer (PARTENAIRE) :", error.message);
      return false;
    }
  }

  return false;
}

/* -------------------- Staff (ADMIN/EDITOR/SUPERVISEUR/PARTENAIRE) : signaler un volontaire -------------------- */
const requireReporter = [authMiddleware(), requireRole("ADMIN", "EDITOR", "SUPERVISEUR", "PARTENAIRE")];
const requireAdmin = [authMiddleware(), requireRole("ADMIN")];
const requireStaff = [authMiddleware(), requireRole("ADMIN", "EDITOR", "SUPERVISEUR", "PARTENAIRE")];

volunteerDisciplineRouter.post("/reports", ...requireReporter, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { programId, applicationId, volunteerId: bodyVolunteerId, reason } = body;

    if (!programId || !reason?.trim()) {
      return c.json({ message: "Programme et motif requis" }, 400);
    }
    if (!applicationId && !bodyVolunteerId) {
      return c.json({ message: "Candidature ou volontaire requis" }, 400);
    }

    const program = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(programId)
      .first();
    if (!program) return c.json({ message: "Programme introuvable" }, 404);

    let volunteerId = bodyVolunteerId || null;
    let application = null;

    if (applicationId) {
      application = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?")
        .bind(applicationId)
        .first();
      if (!application || String(application.program_id) !== String(programId)) {
        return c.json({ message: "Candidature introuvable pour ce programme" }, 404);
      }
      // Adapte le snake_case D1 vers le camelCase attendu par canReportVolunteer.
      application.status = application.status;
      if (application.volunteer_id) {
        volunteerId = application.volunteer_id;
      } else {
        let volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE email = ?")
          .bind(application.applicant_email)
          .first();
        if (!volunteer) {
          const id = newId();
          const now = nowIso();
          await c.env.DB.prepare(
            `INSERT INTO volunteers (id, nom, prenom, email, telephone, is_active, programs, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, '[]', ?, ?)`
          )
            .bind(id, application.applicant_last_name, application.applicant_first_name, application.applicant_email, application.applicant_phone || "", now, now)
            .run();
          volunteerId = id;
        } else {
          volunteerId = volunteer.id;
        }
      }
    }

    if (!(await canReportVolunteer(c, program, volunteerId, user, { application }))) {
      return c.json({ message: "Vous n'êtes pas autorisé à signaler ce volontaire" }, 403);
    }

    const id = newId();
    const now = nowIso();
    await c.env.DB.prepare(
      `INSERT INTO volunteer_reports
        (id, volunteer_id, program_id, reported_by, reported_by_role, reason, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
    )
      .bind(id, volunteerId, programId, user.id || user.sub, user.role || "", reason.trim(), now, now)
      .run();

    const report = await c.env.DB.prepare("SELECT * FROM volunteer_reports WHERE id = ?").bind(id).first();
    return c.json({ message: "Signalement enregistré", report }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN uniquement : file des signalements -------------------- */
volunteerDisciplineRouter.get("/reports", ...requireAdmin, async (c) => {
  try {
    const status = c.req.query("status");
    const where = status ? "WHERE status = ?" : "";
    const params = status ? [status] : [];

    const { results: reports } = await c.env.DB.prepare(
      `SELECT * FROM volunteer_reports ${where} ORDER BY created_at DESC`
    )
      .bind(...params)
      .all();

    // Volontaires, auteurs du signalement et programmes : lectures best-effort,
    // en IDs bruts (pas de JOIN), portées par d'autres agents en parallèle.
    let volunteerById = new Map();
    try {
      const ids = [...new Set(reports.map((r) => r.volunteer_id))];
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        const { results } = await c.env.DB.prepare(
          `SELECT id, nom, prenom, email, telephone FROM volunteers WHERE id IN (${placeholders})`
        )
          .bind(...ids)
          .all();
        volunteerById = new Map(results.map((v) => [v.id, v]));
      }
    } catch (error) {
      console.error("listReports (volunteers) :", error.message);
    }

    let reporterById = new Map();
    try {
      const ids = [...new Set(reports.map((r) => r.reported_by))];
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        const { results } = await c.env.DB.prepare(
          `SELECT id, name, email FROM gestionamp_users WHERE id IN (${placeholders})`
        )
          .bind(...ids)
          .all();
        reporterById = new Map(results.map((u) => [u.id, u]));
      }
    } catch (error) {
      console.error("listReports (gestionamp_users) :", error.message);
    }

    let programById = new Map();
    try {
      const ids = [...new Set(reports.map((r) => r.program_id))];
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        const { results } = await c.env.DB.prepare(
          `SELECT id, title FROM volunteer_programs WHERE id IN (${placeholders})`
        )
          .bind(...ids)
          .all();
        programById = new Map(results.map((p) => [p.id, p]));
      }
    } catch (error) {
      console.error("listReports (volunteer_programs) :", error.message);
    }

    const items = reports.map((r) => ({
      id: r.id,
      _id: r.id,
      volunteer: volunteerById.get(r.volunteer_id) || null,
      programTitle: programById.get(r.program_id)?.title || "?",
      reportedByName: reporterById.get(r.reported_by)?.name || "?",
      reportedByRole: r.reported_by_role,
      reason: r.reason,
      status: r.status,
      resolution: r.resolution,
      createdAt: r.created_at,
    }));

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN uniquement : classer un signalement sans suite -------------------- */
volunteerDisciplineRouter.patch("/reports/:id/dismiss", ...requireAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const report = await c.env.DB.prepare("SELECT * FROM volunteer_reports WHERE id = ?").bind(id).first();
    if (!report) return c.json({ message: "Signalement introuvable" }, 404);
    if (report.status === "REVIEWED") return c.json({ message: "Ce signalement a déjà été traité" }, 409);

    await c.env.DB.prepare(
      `UPDATE volunteer_reports SET status = 'REVIEWED', reviewed_by = ?, reviewed_at = ?, resolution = 'DISMISSED', updated_at = ? WHERE id = ?`
    )
      .bind(user.id || user.sub, nowIso(), nowIso(), id)
      .run();

    return c.json({ message: "Signalement classé sans suite" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN uniquement : appliquer une sanction -------------------- */
/* Fonctionne aussi bien à partir d'un signalement (reportId fourni, marqué
   REVIEWED en conséquence) que directement sur un volontaire choisi
   librement (reportId absent). */
volunteerDisciplineRouter.post("/sanctions", ...requireAdmin, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { volunteerId, type, reason, suspendedUntil, reportId } = body;

    if (!volunteerId || !type || !reason?.trim()) {
      return c.json({ message: "Volontaire, type et motif requis" }, 400);
    }
    if (!["WARNING", "SUSPENSION", "BAN"].includes(type)) {
      return c.json({ message: "Type de sanction invalide" }, 400);
    }
    if (type === "SUSPENSION" && !suspendedUntil) {
      return c.json({ message: "Date de fin de suspension requise" }, 400);
    }

    const volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE id = ?").bind(volunteerId).first();
    if (!volunteer) return c.json({ message: "Volontaire introuvable" }, 404);

    const sanctionId = newId();
    const now = nowIso();
    const suspendedUntilIso = type === "SUSPENSION" ? new Date(suspendedUntil).toISOString() : null;

    await c.env.DB.prepare(
      `INSERT INTO volunteer_sanctions
        (id, volunteer_id, type, reason, report_id, applied_by, applied_at, suspended_until, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
    )
      .bind(sanctionId, volunteerId, type, reason.trim(), reportId || null, user.id || user.sub, now, suspendedUntilIso, now, now)
      .run();

    if (type === "SUSPENSION") {
      await c.env.DB.prepare("UPDATE volunteers SET is_active = 0, updated_at = ? WHERE id = ?")
        .bind(now, volunteerId)
        .run();
      await sendSuspensionEmail(c, volunteer, reason.trim(), suspendedUntilIso);
    } else if (type === "BAN") {
      const blacklistId = newId();
      await c.env.DB.prepare(
        `INSERT INTO blacklisted_volunteers
          (id, nom, prenom, email, telephone, reason, banned_at, banned_by, original_volunteer_id, sanction_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(blacklistId, volunteer.nom, volunteer.prenom, volunteer.email, volunteer.telephone || "", reason.trim(), now, user.id || user.sub, volunteerId, sanctionId, now, now)
        .run();
      await sendBanEmail(c, volunteer, reason.trim());
      // Supprimé APRÈS l'envoi de l'email d'exclusion (a besoin de volunteer.email),
      // comme côté Express : le compte est archivé dans blacklisted_volunteers,
      // jamais récupérable ensuite.
      await c.env.DB.prepare("DELETE FROM volunteers WHERE id = ?").bind(volunteerId).run();
    } else {
      await sendWarningEmail(c, volunteer, reason.trim());
    }

    if (reportId) {
      await c.env.DB.prepare(
        `UPDATE volunteer_reports SET status = 'REVIEWED', reviewed_by = ?, reviewed_at = ?, resolution = ?, sanction_id = ?, updated_at = ? WHERE id = ?`
      )
        .bind(user.id || user.sub, now, type, sanctionId, now, reportId)
        .run();
    }

    const sanction = await c.env.DB.prepare("SELECT * FROM volunteer_sanctions WHERE id = ?").bind(sanctionId).first();
    return c.json({ message: "Sanction appliquée", sanction }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN uniquement : lever une sanction -------------------- */
volunteerDisciplineRouter.patch("/sanctions/:id/lift", ...requireAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { liftReason } = body;

    const sanction = await c.env.DB.prepare("SELECT * FROM volunteer_sanctions WHERE id = ?").bind(id).first();
    if (!sanction) return c.json({ message: "Sanction introuvable" }, 404);
    if (sanction.status === "LIFTED") return c.json({ message: "Cette sanction est déjà levée" }, 409);

    const now = nowIso();
    await c.env.DB.prepare(
      `UPDATE volunteer_sanctions SET status = 'LIFTED', lifted_by = ?, lifted_at = ?, lift_reason = ?, updated_at = ? WHERE id = ?`
    )
      .bind(user.id || user.sub, now, liftReason?.trim() || "", now, id)
      .run();

    if (sanction.type === "SUSPENSION") {
      await c.env.DB.prepare("UPDATE volunteers SET is_active = 1, updated_at = ? WHERE id = ?")
        .bind(now, sanction.volunteer_id)
        .run();
    } else if (sanction.type === "BAN") {
      await c.env.DB.prepare("DELETE FROM blacklisted_volunteers WHERE sanction_id = ?").bind(sanction.id).run();
    }

    return c.json({ message: "Sanction levée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : historique des sanctions d'un volontaire -------------------- */
volunteerDisciplineRouter.get("/volunteers/:id/sanctions", ...requireStaff, async (c) => {
  try {
    const id = c.req.param("id");
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_sanctions WHERE volunteer_id = ? ORDER BY applied_at DESC"
    )
      .bind(id)
      .all();
    return c.json({ items: results });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN uniquement : sanctions actuellement actives -------------------- */
volunteerDisciplineRouter.get("/sanctions/active", ...requireAdmin, async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_sanctions WHERE status = 'ACTIVE' ORDER BY applied_at DESC"
    ).all();

    let volunteerById = new Map();
    try {
      const ids = [...new Set(results.map((s) => s.volunteer_id))];
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        const { results: volunteers } = await c.env.DB.prepare(
          `SELECT id, nom, prenom, email, telephone FROM volunteers WHERE id IN (${placeholders})`
        )
          .bind(...ids)
          .all();
        volunteerById = new Map(volunteers.map((v) => [v.id, v]));
      }
    } catch (error) {
      console.error("listActiveSanctions (volunteers) :", error.message);
    }

    const items = results.map((s) => ({ ...s, volunteerId: volunteerById.get(s.volunteer_id) || s.volunteer_id }));
    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : liste noire complète (croisée côté client) -------------------- */
volunteerDisciplineRouter.get("/blacklist", ...requireStaff, async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM blacklisted_volunteers ORDER BY banned_at DESC"
    ).all();
    return c.json({ items: results });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { volunteerDisciplineRouter };
