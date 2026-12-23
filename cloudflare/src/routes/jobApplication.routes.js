import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";
import { uploadToCloudinary } from "../lib/cloudinaryUpload.js";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_CV_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/jpeg",
  "image/png",
];

// Port du domaine "job-applications" (Express: controllers/jobApplicationController.js,
// 483 lignes, + routes/jobApplicationRoute.js + models/jobApplication.js). Stockage :
// Cloudflare D1 (binding "DB"), table "job_applications" (migration 0035). Dépend de
// "cms_job_postings" (migration 0014, déjà porté dans routes/cms/job.routes.js) — la
// fonction getJobAccess() ci-dessous est une copie exacte de celle de job.routes.js
// (même choix de duplication que fait déjà ce fichier plutôt que de factoriser),
// et de "personnel" (migration 0035, routes/personnel.routes.js).
const jobApplicationRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function parseJsonSafe(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

const DEFAULT_APPLICATION_FORM = { fields: [], estimatedDuration: "", backgroundColor: "", textColor: "" };

// Mêmes 4 champs verrouillés que côté Express (DEFAULT_BUILTIN_FIELDS).
const DEFAULT_BUILTIN_FIELDS = [
  { id: "applicantFirstName", label: "Quel est votre prénom ?", type: "TEXT", required: true, locked: true },
  { id: "applicantLastName", label: "Quel est votre nom ?", type: "TEXT", required: true, locked: true },
  { id: "applicantEmail", label: "Quelle est votre adresse email ?", type: "EMAIL", required: true, locked: true },
  { id: "applicantPhone", label: "Un numéro de téléphone pour vous joindre ?", type: "PHONE", required: false, locked: false },
];

function ensureBuiltinFields(fields) {
  const existingIds = new Set((fields || []).map((f) => f.id));
  const missing = DEFAULT_BUILTIN_FIELDS.filter((f) => !existingIds.has(f.id));
  return missing.length ? [...missing, ...(fields || [])] : fields || [];
}

// Validation simplifiée : l'original (utils/applicationFormLogic.js#validateApplicationResponses)
// gère les types/conditionnels/regex de tous les champs personnalisés — non porté ici
// (dépendance transverse non demandée dans ce chantier). On ne revalide que les champs
// requis au niveau le plus basique (présence), comme garde-fou serveur ; la validation
// fine (types, regex, conditionnels) reste à la charge du client, comme déjà le cas pour
// les tailles/types de fichier (voir uploadApplicationFile ci-dessous).
function validateRequiredFields(fields, payload) {
  for (const field of fields || []) {
    const raw = payload[field.id];
    const isEmpty = !String(raw ?? "").trim();
    if (field.required && isEmpty) {
      return `Le champ "${field.label || field.id}" est requis`;
    }
    if (!isEmpty && field.type === "PHONE" && !/^[0-9]{10}$/.test(String(raw).trim())) {
      return `Le champ "${field.label || field.id}" doit contenir exactement 10 chiffres, sans indicatif`;
    }
  }
  return null;
}

function rowToJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    status: row.status,
    applicationForm: parseJsonSafe(row.application_form, DEFAULT_APPLICATION_FORM),
    staffAccess: parseJsonSafe(row.staff_access, []),
  };
}

function getJobAccess(job, user) {
  if (user.role === "ADMIN") {
    return { canEditForm: true, canViewApplications: true, canReviewApplications: true, isAdmin: true };
  }
  const entry = (job.staffAccess || []).find((a) => String(a.userId) === String(user.id));
  if (!entry) {
    return { canEditForm: false, canViewApplications: false, canReviewApplications: false, isAdmin: false };
  }
  return {
    canEditForm: !!entry.canEditForm,
    canViewApplications: !!entry.canViewApplications || !!entry.canReviewApplications,
    canReviewApplications: !!entry.canReviewApplications,
    isAdmin: false,
  };
}

function rowToApplication(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    jobPostingId: row.job_posting_id,
    applicantFirstName: row.applicant_first_name,
    applicantLastName: row.applicant_last_name,
    applicantEmail: row.applicant_email,
    applicantPhone: row.applicant_phone,
    responses: parseJsonSafe(row.responses, {}),
    status: row.status,
    staffNotes: row.staff_notes,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    personnelId: row.personnel_id,
    proposedCategory: row.proposed_category,
    proposedNotes: row.proposed_notes,
    proposedBy: row.proposed_by,
    proposedAt: row.proposed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Même mécanisme que gestionamp/user.routes.js#sendResendEmail (fetch direct à l'API
// Resend — "resend" npm lib côté Express remplacée partout ailleurs sur ce Worker par
// un simple fetch, pas de dépendance supplémentaire à ajouter à package.json).
async function sendResendEmail(c, { to, subject, text, html }) {
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: "RECRUTEMENT AMP BENIN <candidatures@ampbenin.org>", to, subject, text, html }),
    });
  } catch (mailError) {
    console.error("Erreur envoi email recrutement:", mailError.message);
  }
}

const fullName = (app) => `${app.applicantFirstName} ${app.applicantLastName}`;

async function sendReceivedEmail(c, application, job) {
  const name = fullName(application);
  await sendResendEmail(c, {
    to: application.applicantEmail,
    subject: `Candidature reçue — ${job.title}`,
    text: `Bonjour ${name},\n\nNous avons bien reçu votre candidature pour "${job.title}". Notre équipe va l'examiner et vous serez averti(e) par email si votre profil est retenu.\n\nMerci de votre intérêt pour AMP BÉNIN !`,
    html: `<p>Bonjour ${name},</p><p>Nous avons bien reçu votre candidature pour <strong>${job.title}</strong>.</p><p>Notre équipe va l'examiner et vous serez averti(e) par email si votre profil est retenu.</p><p>Merci de votre intérêt pour AMP BÉNIN !</p>`,
  });
}

async function sendRetainedEmail(c, application, job) {
  const name = fullName(application);
  const jobLabel = job ? `pour "${job.title}"` : "";
  await sendResendEmail(c, {
    to: application.applicantEmail,
    subject: `Candidature retenue ${jobLabel} — AMP BÉNIN`,
    text: `Bonjour ${name},\n\nFélicitations, votre candidature ${jobLabel} a été retenue. Notre équipe va vous recontacter pour la suite.\n\nBienvenue chez AMP BÉNIN !`,
    html: `<p>Bonjour ${name},</p><p>Félicitations, votre candidature ${jobLabel} a été retenue.</p><p>Notre équipe va vous recontacter pour la suite.</p><p>Bienvenue chez AMP BÉNIN !</p>`,
  });
}

// --- Interne : crée/relie le Personnel et finalise RETAINED (finalizeRetain) ---
async function finalizeRetain(c, application, job, { category, notes }, adminId) {
  const db = c.env.DB;
  let personnel = await db.prepare("SELECT * FROM personnel WHERE email = ?").bind(application.applicantEmail).first();
  const now = new Date().toISOString();

  if (!personnel) {
    const personnelId = genId();
    await db
      .prepare(
        `INSERT INTO personnel
         (id, first_name, last_name, email, phone, category, status, hired_at, notes, source_job_posting_id, source_application_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIF', ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        personnelId,
        application.applicantFirstName,
        application.applicantLastName,
        application.applicantEmail,
        application.applicantPhone || "",
        category.trim(),
        now,
        notes || "",
        application.jobPostingId,
        application.id,
        adminId,
        now,
        now
      )
      .run();
    personnel = await db.prepare("SELECT * FROM personnel WHERE id = ?").bind(personnelId).first();
  } else {
    await db
      .prepare("UPDATE personnel SET category = ?, notes = ?, updated_at = ? WHERE id = ?")
      .bind(category.trim(), notes || personnel.notes, now, personnel.id)
      .run();
    personnel = await db.prepare("SELECT * FROM personnel WHERE id = ?").bind(personnel.id).first();
  }

  await db
    .prepare(
      "UPDATE job_applications SET status = 'RETAINED', reviewed_by = ?, reviewed_at = ?, personnel_id = ?, updated_at = ? WHERE id = ?"
    )
    .bind(adminId, now, personnel.id, now, application.id)
    .run();

  const updatedApplication = rowToApplication(
    await db.prepare("SELECT * FROM job_applications WHERE id = ?").bind(application.id).first()
  );
  await sendRetainedEmail(c, updatedApplication, job);
  return { application: updatedApplication, personnel };
}

// --- Public : GET /form/:jobPostingId (getApplicationForm) ---
jobApplicationRouter.get("/form/:jobPostingId", async (c) => {
  try {
    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?")
      .bind(c.req.param("jobPostingId"))
      .first();
    const job = rowToJob(row);
    if (!job || job.status !== "PUBLISHED") {
      return c.json({ message: "Offre introuvable" }, 404);
    }

    return c.json({
      title: job.title,
      estimatedDuration: job.applicationForm?.estimatedDuration || "",
      backgroundColor: job.applicationForm?.backgroundColor || "",
      textColor: job.applicationForm?.textColor || "",
      fields: ensureBuiltinFields(job.applicationForm?.fields),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Public : POST /upload-file (uploadApplicationFile) ---
// Port de controllers/jobApplicationController.js#uploadApplicationFile : upload
// de CV/document, signé direct vers Cloudinary (voir lib/cloudinaryUpload.js).
// Ne persiste rien en D1 — l'URL renvoyée est stockée par le front dans le champ
// "responses" (JSON) au moment de POST / (applyToJob), comme côté Express.
jobApplicationRouter.post("/upload-file", async (c) => {
  try {
    const body = await c.req.parseBody().catch(() => ({}));
    const file = body.file;

    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (file.size > MAX_FILE_SIZE) {
      return c.json({ message: "Fichier trop volumineux (max 10 Mo)" }, 400);
    }
    if (file.type && !ALLOWED_CV_TYPES.includes(file.type)) {
      return c.json({ message: "Type de fichier non autorisé (PDF, Word ou image attendu)" }, 400);
    }

    let uploaded;
    try {
      uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, { folder: "recruitment/applications" });
    } catch (uploadError) {
      console.error(uploadError);
      return c.json({ message: "Échec de l'upload vers Cloudinary", error: uploadError.message }, 500);
    }

    return c.json({ url: uploaded.secureUrl }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Public : POST / (applyToJob) ---
jobApplicationRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { jobPostingId, applicantFirstName, applicantLastName, applicantEmail, applicantPhone, responses } = body;

    if (!jobPostingId) return c.json({ message: "jobPostingId requis" }, 400);
    if (!applicantFirstName || !applicantLastName || !applicantEmail) {
      return c.json({ message: "Prénom, nom et email requis" }, 400);
    }

    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(jobPostingId).first();
    const job = rowToJob(row);
    if (!job || job.status !== "PUBLISHED") {
      return c.json({ message: "Offre introuvable" }, 404);
    }

    const fields = ensureBuiltinFields(job.applicationForm?.fields);
    const validationError = validateRequiredFields(fields, {
      ...(responses || {}),
      applicantFirstName,
      applicantLastName,
      applicantEmail,
      applicantPhone,
    });
    if (validationError) return c.json({ message: validationError }, 400);

    const existing = await c.env.DB.prepare(
      "SELECT id FROM job_applications WHERE job_posting_id = ? AND applicant_email = ?"
    )
      .bind(jobPostingId, applicantEmail)
      .first();
    if (existing) {
      return c.json({ message: "Vous avez déjà postulé à cette offre" }, 409);
    }

    const id = genId();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO job_applications
       (id, job_posting_id, applicant_first_name, applicant_last_name, applicant_email, applicant_phone, responses, status, staff_notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'RECEIVED', '', ?, ?)`
    )
      .bind(id, jobPostingId, applicantFirstName, applicantLastName, applicantEmail, applicantPhone || "", JSON.stringify(responses || {}), now, now)
      .run();

    const application = rowToApplication(
      await c.env.DB.prepare("SELECT * FROM job_applications WHERE id = ?").bind(id).first()
    );
    await sendReceivedEmail(c, application, job);

    return c.json({ message: "Candidature envoyée avec succès", id }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Staff : GET / (listApplications) --- authentifié, accès vérifié par offre ---
jobApplicationRouter.get("/", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const jobPostingId = c.req.query("jobPostingId");
    if (!jobPostingId) return c.json({ message: "jobPostingId requis" }, 400);

    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(jobPostingId).first();
    const job = rowToJob(row);
    if (!job) return c.json({ message: "Offre introuvable" }, 404);
    if (!getJobAccess(job, user).canViewApplications) {
      return c.json({ message: "Vous n'êtes pas autorisé à consulter les candidatures de cette offre" }, 403);
    }

    const status = c.req.query("status");
    const search = c.req.query("search");
    const conditions = ["job_posting_id = ?"];
    const params = [jobPostingId];
    if (status) {
      conditions.push("status = ?");
      params.push(status);
    }
    if (search?.trim()) {
      const like = `%${search.trim()}%`;
      conditions.push("(applicant_first_name LIKE ? OR applicant_last_name LIKE ? OR applicant_email LIKE ? OR applicant_phone LIKE ?)");
      params.push(like, like, like, like);
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM job_applications WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`
    )
      .bind(...params)
      .all();

    return c.json({ items: results.map(rowToApplication) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

async function loadApplicationAndJob(c, id) {
  const application = rowToApplication(
    await c.env.DB.prepare("SELECT * FROM job_applications WHERE id = ?").bind(id).first()
  );
  if (!application) return { application: null, job: null };
  const job = rowToJob(
    await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(application.jobPostingId).first()
  );
  return { application, job };
}

// --- Staff : PATCH /:id/review (moveToReview) ---
jobApplicationRouter.patch("/:id/review", authMiddleware(), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const { application, job } = await loadApplicationAndJob(c, id);
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (!job || !getJobAccess(job, user).canReviewApplications) {
      return c.json({ message: "Vous n'êtes pas autorisé à étudier les candidatures de cette offre" }, 403);
    }
    if (application.status !== "RECEIVED") {
      return c.json({ message: 'Cette candidature n\'est plus au statut "Reçue"' }, 409);
    }

    const body = await c.req.json().catch(() => ({}));
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE job_applications SET status = 'UNDER_REVIEW', staff_notes = COALESCE(?, staff_notes), reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(typeof body.staffNotes === "string" ? body.staffNotes : null, user?.id || user?.sub || null, now, now, id)
      .run();

    const updated = rowToApplication(await c.env.DB.prepare("SELECT * FROM job_applications WHERE id = ?").bind(id).first());
    return c.json({ message: "Candidature passée en étude", item: updated });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Staff : PATCH /:id/notes (updateNotes) ---
jobApplicationRouter.patch("/:id/notes", authMiddleware(), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const { application, job } = await loadApplicationAndJob(c, id);
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (!job || !getJobAccess(job, user).canReviewApplications) {
      return c.json({ message: "Vous n'êtes pas autorisé à étudier les candidatures de cette offre" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    await c.env.DB.prepare("UPDATE job_applications SET staff_notes = ?, updated_at = ? WHERE id = ?")
      .bind(body.staffNotes || "", new Date().toISOString(), id)
      .run();

    const updated = rowToApplication(await c.env.DB.prepare("SELECT * FROM job_applications WHERE id = ?").bind(id).first());
    return c.json({ message: "Note enregistrée", item: updated });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Staff : PATCH /:id/retain (retainApplication) ---
jobApplicationRouter.patch("/:id/retain", authMiddleware(), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { category, notes } = body;
    if (!category?.trim()) return c.json({ message: "Catégorie d'agent requise" }, 400);

    const { application, job } = await loadApplicationAndJob(c, id);
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (application.status === "RETAINED") return c.json({ message: "Cette candidature est déjà retenue" }, 409);
    if (application.status === "PENDING_VALIDATION") {
      return c.json({ message: "Cette candidature est déjà en attente de validation ADMIN" }, 409);
    }
    if (!job || !getJobAccess(job, user).canReviewApplications) {
      return c.json({ message: "Vous n'êtes pas autorisé à étudier les candidatures de cette offre" }, 403);
    }

    if (user.role === "ADMIN") {
      const { application: finalApp, personnel } = await finalizeRetain(
        c,
        application,
        job,
        { category, notes },
        user.id || user.sub
      );
      return c.json({ message: "Candidature retenue, ajoutée au personnel", item: finalApp, personnel });
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE job_applications SET status = 'PENDING_VALIDATION', proposed_category = ?, proposed_notes = ?, proposed_by = ?, proposed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(category.trim(), notes || "", user.id || user.sub, now, now, id)
      .run();

    const updated = rowToApplication(await c.env.DB.prepare("SELECT * FROM job_applications WHERE id = ?").bind(id).first());
    return c.json({ message: "Rétention proposée — en attente de validation par un ADMIN", item: updated });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- ADMIN uniquement : PATCH /:id/validate-retain (validateRetain) ---
jobApplicationRouter.patch("/:id/validate-retain", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const { application, job } = await loadApplicationAndJob(c, id);
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (application.status !== "PENDING_VALIDATION") {
      return c.json({ message: "Cette candidature n'est pas en attente de validation" }, 409);
    }

    const body = await c.req.json().catch(() => ({}));
    const category = body?.category?.trim() || application.proposedCategory;
    const notes = body?.notes ?? application.proposedNotes;
    if (!category) return c.json({ message: "Catégorie d'agent requise" }, 400);

    const { application: finalApp, personnel } = await finalizeRetain(
      c,
      application,
      job,
      { category, notes },
      user.id || user.sub
    );
    return c.json({ message: "Rétention validée, candidat ajouté au personnel", item: finalApp, personnel });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Staff : PATCH /:id/reject (rejectApplication) ---
jobApplicationRouter.patch("/:id/reject", authMiddleware(), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const { application, job } = await loadApplicationAndJob(c, id);
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (!job || !getJobAccess(job, user).canReviewApplications) {
      return c.json({ message: "Vous n'êtes pas autorisé à étudier les candidatures de cette offre" }, 403);
    }
    if (application.status === "RETAINED") return c.json({ message: "Cette candidature est déjà retenue" }, 409);

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE job_applications SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(user.id || user.sub, now, now, id)
      .run();

    const updated = rowToApplication(await c.env.DB.prepare("SELECT * FROM job_applications WHERE id = ?").bind(id).first());
    return c.json({ message: "Candidature refusée", item: updated });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- ADMIN uniquement : DELETE /:id (deleteApplication) --- jamais délégable.
jobApplicationRouter.delete("/:id", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT id FROM job_applications WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Candidature introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM job_applications WHERE id = ?").bind(id).run();
    return c.json({ message: "Candidature supprimée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { jobApplicationRouter };
