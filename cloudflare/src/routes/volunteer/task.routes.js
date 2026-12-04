import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";
import { uploadToCloudinary } from "../../lib/cloudinaryUpload.js";

// Port de controllers/volunteerTaskController.js + models/volunteerTaskSubmission.js
// (Express/Mongoose) vers Cloudflare D1 — suivi des tâches de mission des
// volontaires. Tables : volunteer_task_submissions, volunteer_mission_assignments
// (migration 0033_volunteer_tasks.sql). Programme parent : volunteer_programs
// (migration 0026/0030, portée en parallèle), tasks = JSON TEXT dessus.
//
// IDs bruts TEXT vers volunteer_programs/volunteers/gestionamp_users/
// volunteer_applications/volunteer_application_groups, SANS JOIN SQL —
// chaque lecture croisée se fait par requête séparée, en best-effort
// (try/catch, ne fait jamais échouer la route principale) quand la table
// est portée par un autre agent en parallèle.
//
// volunteer_mission_assignments (statut/assignedAt/finalReportReopenedAt
// d'un volontaire sur un programme) n'existe nulle part ailleurs en D1 au
// moment de ce portage (Volunteer.programs[] côté Express n'est pas encore
// porté) : ce module en est donc la source de vérité, voir le commentaire
// en tête de la migration.
//
// Authentification "Mon espace" volontaire : aucun middleware JWT dédié
// n'existe encore côté Workers pour les volontaires (routes/volunteer est
// vide avant ce portage) — authMiddleware() générique (même JWT_SECRET,
// vérification jose) est réutilisé ici, en traitant simplement
// c.get("user").id comme l'id du volontaire connecté. HYPOTHÈSE À VÉRIFIER
// par le chef d'équipe quand le portage volunteer-auth sera fait : si un
// secret/payload différent est utilisé côté Express (volunteerAuthMiddleware),
// il faudra passer ce secret explicitement ici, comme le fait déjà
// numsal/course.routes.js pour son propre cas similaire.
//
// Upload d'image de preuve (Cloudinary, multipart) : HORS PÉRIMÈTRE, voir le
// stub 501 de uploadProofImage ci-dessous (même motif que partner-logo dans
// gestionamp/user.routes.js).

const taskRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function parseJsonSafe(text, fallback) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const DEFAULT_PROOF_FIELDS = [
  {
    id: "description", label: "Description", type: "TEXTAREA", required: true,
    locked: false, options: [], validation: {}, conditional: { fieldId: "", values: [] },
  },
];

/* --- Logique de formulaire de candidature (champs de preuve), portée telle
   quelle depuis utils/applicationFormLogic.js (Express), inline ici faute
   de livrable "utils" partagé autorisé pour cette tâche — même choix que
   numsal/course.routes.js. --- */
function isFieldVisible(field, responses, fieldsById, guard = new Set()) {
  if (!field.conditional?.fieldId) return true;
  if (guard.has(field.id)) return false;
  const parent = fieldsById.get(field.conditional.fieldId);
  if (!parent) return false;
  guard.add(field.id);
  if (!isFieldVisible(parent, responses, fieldsById, guard)) return false;
  const rawParentValue = responses?.[parent.id];
  const parentValueStr = typeof rawParentValue === "boolean" ? String(rawParentValue) : (rawParentValue ?? "");
  return (field.conditional.values || []).includes(parentValueStr);
}

function validateApplicationResponses(fields, responses) {
  const fieldsById = new Map(fields.map((f) => [f.id, f]));
  for (const field of fields) {
    if (!isFieldVisible(field, responses, fieldsById)) continue;
    const value = responses?.[field.id];
    const isEmpty = field.type === "IMAGE"
      ? !Array.isArray(value) || value.length === 0
      : value === undefined || value === null || value === "";
    if (field.required && isEmpty) return `Le champ "${field.label}" est requis`;
    if (isEmpty) continue;
    const v = field.validation || {};
    if (["TEXT", "TEXTAREA", "EMAIL", "PHONE"].includes(field.type)) {
      const str = String(value);
      if (v.minLength && str.length < v.minLength) return `"${field.label}" doit contenir au moins ${v.minLength} caractères`;
      if (v.maxLength && str.length > v.maxLength) return `"${field.label}" doit contenir au plus ${v.maxLength} caractères`;
      if (v.pattern) {
        try {
          if (!new RegExp(v.pattern).test(str)) return `"${field.label}" ne respecte pas le format attendu`;
        } catch {
          // pattern invalide côté gestionnaire : ignoré plutôt que de bloquer le volontaire
        }
      }
      if (field.type === "EMAIL" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str)) return `"${field.label}" doit être un email valide`;
    }
    if (field.type === "NUMBER") {
      const num = Number(value);
      if (Number.isNaN(num)) return `"${field.label}" doit être un nombre`;
      if (v.min !== null && v.min !== undefined && num < v.min) return `"${field.label}" doit être supérieur ou égal à ${v.min}`;
      if (v.max !== null && v.max !== undefined && num > v.max) return `"${field.label}" doit être inférieur ou égal à ${v.max}`;
    }
    if (field.type === "SELECT" && field.options?.length && !field.options.includes(value)) {
      return `"${field.label}" doit être une des valeurs proposées`;
    }
    if (field.type === "URL" && !/^https?:\/\/.+/i.test(String(value))) {
      return `"${field.label}" doit être un lien valide (commençant par http:// ou https://)`;
    }
    if (field.type === "IMAGE") {
      if (!Array.isArray(value) || !value.every((url) => typeof url === "string" && url)) {
        return `"${field.label}" doit être une liste de photos valides`;
      }
      if (v.maxImages && value.length > v.maxImages) return `"${field.label}" accepte au maximum ${v.maxImages} photo(s)`;
    }
    if (field.type === "FILE" && typeof value !== "string") return `"${field.label}" doit être un fichier valide`;
  }
  return null;
}

/* --- Logique pure de suivi de tâches, portée depuis utils/volunteerTaskLogic.js --- */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const startOfDay = (date) => {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

// Clé stable pour une occurrence (null = tâche ONCE) — utilisée à la fois en
// mémoire et comme colonne occurrence_date (chaîne ISO ou "" pour ONCE, voir
// migration).
const occurrenceDbValue = (occurrenceDate) => (occurrenceDate ? startOfDay(occurrenceDate).toISOString() : "");
const occurrenceMemoKey = (taskId, occurrenceDate) =>
  `${taskId}|${occurrenceDate ? startOfDay(occurrenceDate).getTime() : "once"}`;

function getDueOccurrences(task, assignedAt, programEndDate) {
  if (task.recurrence === "ONCE") return [null];
  const start = startOfDay(assignedAt);
  const today = startOfDay(new Date());
  const cap = programEndDate ? startOfDay(programEndDate) : today;
  const end = cap < today ? cap : today;
  if (end < start) return [];
  const stepDays = task.recurrence === "WEEKLY" ? 7 : 1;
  const occurrences = [];
  for (let t = start.getTime(); t <= end.getTime(); t += stepDays * MS_PER_DAY) {
    occurrences.push(new Date(t));
  }
  return occurrences;
}

function computeProgress(tasks, assignedAt, programEndDate, submissions) {
  const approvedKeys = new Set(
    submissions
      .filter((s) => s.status === "APPROVED")
      .map((s) => occurrenceMemoKey(s.taskId, s.occurrenceDate))
  );
  let totalDue = 0;
  let approved = 0;
  for (const task of tasks) {
    const due = getDueOccurrences(task, assignedAt, programEndDate);
    for (const occurrenceDate of due) {
      totalDue += 1;
      if (approvedKeys.has(occurrenceMemoKey(task.id, occurrenceDate))) approved += 1;
    }
  }
  const percent = totalDue > 0 ? Math.round((approved / totalDue) * 100) : 0;
  return { totalDue, approved, percent };
}

const getEffectiveProofFields = (task) =>
  (task.proofForm?.fields?.length > 0) ? task.proofForm.fields : DEFAULT_PROOF_FIELDS;

function isTaskPublished(task) {
  if (task.status === "PUBLISHED") return true;
  if (task.status === "SCHEDULED" && task.scheduledPublishAt && new Date(task.scheduledPublishAt) <= new Date()) return true;
  return false;
}

const getPublishedTasks = (program) => (program.tasks || []).filter(isTaskPublished);
const getRegularTasks = (program) => getPublishedTasks(program).filter((t) => !t.isFinalReport);

const isVolunteerMissionClosed = (assignment) => assignment.statut !== "Non disponible";

/* --- Mapping ligne D1 <-> objet JS --- */

function rowToProgram(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    brandColor: row.brand_color,
    tasks: parseJsonSafe(row.tasks, []),
    missionValidationThreshold: row.mission_validation_threshold,
    endDate: row.end_date,
    missionsFinalizedAt: row.missions_finalized_at,
    reviewerIds: parseJsonSafe(row.reviewer_ids, []),
    editorIds: parseJsonSafe(row.editor_ids, []),
  };
}

function rowToSubmission(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    programId: row.program_id,
    volunteerId: row.volunteer_id,
    taskId: row.task_id,
    occurrenceDate: row.occurrence_date || null,
    responses: parseJsonSafe(row.responses, {}),
    proofFieldsSnapshot: parseJsonSafe(row.proof_fields_snapshot, []),
    status: row.status,
    submittedAt: row.submitted_at,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    reviewNote: row.review_note,
    internalNote: row.internal_note,
  };
}

async function getProgramRow(c, programId) {
  return c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?").bind(programId).first();
}

/* Même garde-fou paresseux que closeExpiredPrograms/closeExpiredCourses
   côté Express/NumSAL : republie en base les tâches SCHEDULED échues
   (best-effort — ne bloque jamais l'appelant si ça échoue, isTaskPublished
   reste la source de vérité côté lecture). Implémenté en lisant/réécrivant
   tasks (JSON) plutôt qu'avec un arrayFilters Mongo, qui n'a pas
   d'équivalent SQL direct sur une colonne JSON TEXT. */
async function resolveScheduledTasks(c, program) {
  try {
    if (!program) return program;
    const now = new Date();
    let changed = false;
    const tasks = (program.tasks || []).map((t) => {
      if (t.status === "SCHEDULED" && t.scheduledPublishAt && new Date(t.scheduledPublishAt) <= now) {
        changed = true;
        return { ...t, status: "PUBLISHED", publishedAt: now.toISOString() };
      }
      return t;
    });
    if (changed) {
      await c.env.DB.prepare("UPDATE volunteer_programs SET tasks = ?, updated_at = ? WHERE id = ?")
        .bind(JSON.stringify(tasks), now.toISOString(), program.id)
        .run();
      program.tasks = tasks;
    }
    return program;
  } catch (error) {
    console.error("Erreur resolveScheduledTasks (ignorée) :", error.message);
    return program;
  }
}

function canReviewProgram(program, user) {
  if (user.role === "ADMIN") return true;
  if (user.role === "EDITOR") return (program.editorIds || []).some((id) => String(id) === String(user.id));
  return (program.reviewerIds || []).some((id) => String(id) === String(user.id));
}

/* Charge supervised_assignments du compte connecté (jamais depuis le
   payload JWT, toujours relu frais, même règle que côté Express) et
   retourne l'affectation correspondant à CE programme, ou null si le
   compte n'est pas SUPERVISEUR ou n'a aucune affectation dessus. */
async function getSupervisorAssignment(c, user, programId) {
  if (user.role !== "SUPERVISEUR") return null;
  try {
    const row = await c.env.DB.prepare("SELECT supervised_assignments FROM gestionamp_users WHERE id = ?")
      .bind(user.id)
      .first();
    const assignments = parseJsonSafe(row?.supervised_assignments, []);
    return assignments.find((a) => String(a.programId) === String(programId)) || null;
  } catch (error) {
    console.error("Erreur getSupervisorAssignment (ignorée) :", error.message);
    return null;
  }
}

async function canSuperviseVolunteer(c, program, volunteerId, user) {
  if (canReviewProgram(program, user)) return true;
  const assignment = await getSupervisorAssignment(c, user, program.id);
  if (!assignment) return false;
  return (assignment.volunteerIds || []).some((id) => String(id) === String(volunteerId));
}

async function getMissionAssignment(c, programId, volunteerId) {
  return c.env.DB.prepare("SELECT * FROM volunteer_mission_assignments WHERE program_id = ? AND volunteer_id = ?")
    .bind(programId, volunteerId)
    .first();
}

/* Récupère l'affectation mission d'un volontaire sur un programme,
   l'initialise (assignedAt = maintenant, statut "Non disponible") si elle
   n'existe pas encore — un volontaire qui soumet/consulte sa progression
   pour la première fois sur ce programme n'a jamais été explicitement
   "rattaché" via une autre route déjà portée (hors périmètre de ce
   chantier, voir le commentaire en tête de la migration). */
async function getOrCreateMissionAssignment(c, programId, volunteerId) {
  const existing = await getMissionAssignment(c, programId, volunteerId);
  if (existing) return existing;
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO volunteer_mission_assignments (id, program_id, volunteer_id, statut, assigned_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Non disponible', ?, ?, ?)
     ON CONFLICT(program_id, volunteer_id) DO NOTHING`
  ).bind(genId(), programId, volunteerId, now, now, now).run();
  return getMissionAssignment(c, programId, volunteerId);
}

/* Résout groupe(s)/superviseur(s) d'un volontaire sur CE programme — même
   logique que resolveGroupAndSupervisorNames côté Express, best-effort
   (volunteer_applications/volunteer_application_groups portées en
   parallèle par un autre agent). */
async function resolveGroupAndSupervisorNames(c, programId, volunteerIds) {
  const groupNamesByVolunteerId = new Map();
  const supervisorNamesByVolunteerId = new Map();
  if (volunteerIds.length === 0) return { groupNamesByVolunteerId, supervisorNamesByVolunteerId };

  try {
    const placeholders = volunteerIds.map(() => "?").join(",");
    const { results: applications } = await c.env.DB.prepare(
      `SELECT id, volunteer_id FROM volunteer_applications WHERE program_id = ? AND volunteer_id IN (${placeholders})`
    ).bind(programId, ...volunteerIds).all();
    const applicationIdByVolunteerId = new Map(applications.map((a) => [String(a.volunteer_id), String(a.id)]));

    const { results: groups } = await c.env.DB.prepare(
      "SELECT name, application_ids FROM volunteer_application_groups WHERE program_id = ?"
    ).bind(programId).all();
    const groupNamesByApplicationId = new Map();
    groups.forEach((g) => {
      parseJsonSafe(g.application_ids, []).forEach((appId) => {
        const key = String(appId);
        if (!groupNamesByApplicationId.has(key)) groupNamesByApplicationId.set(key, []);
        groupNamesByApplicationId.get(key).push(g.name);
      });
    });
    volunteerIds.forEach((vid) => {
      const appId = applicationIdByVolunteerId.get(String(vid));
      groupNamesByVolunteerId.set(String(vid), appId ? (groupNamesByApplicationId.get(appId) || []) : []);
    });
  } catch (error) {
    console.error("Erreur résolution groupes (ignorée) :", error.message);
  }

  try {
    const { results: supervisors } = await c.env.DB.prepare(
      `SELECT name, supervised_assignments FROM gestionamp_users
       WHERE role = 'SUPERVISEUR' AND supervised_assignments LIKE ?`
    ).bind(`%${programId}%`).all();
    supervisors.forEach((sup) => {
      const assignments = parseJsonSafe(sup.supervised_assignments, []);
      const assignment = assignments.find((a) => String(a.programId) === String(programId));
      (assignment?.volunteerIds || []).forEach((vid) => {
        const key = String(vid);
        if (!supervisorNamesByVolunteerId.has(key)) supervisorNamesByVolunteerId.set(key, []);
        supervisorNamesByVolunteerId.get(key).push(sup.name);
      });
    });
  } catch (error) {
    console.error("Erreur résolution superviseurs (ignorée) :", error.message);
  }

  return { groupNamesByVolunteerId, supervisorNamesByVolunteerId };
}

/* -------------------- Protégé (Mon espace) : soumettre une preuve -------------------- */
taskRouter.post("/submissions", authMiddleware(), async (c) => {
  try {
    const volunteerId = c.get("user").id;
    const body = await c.req.json().catch(() => ({}));
    const { programId, taskId, occurrenceDate, responses } = body;
    if (!programId || !taskId) return c.json({ message: "Programme et tâche requis" }, 400);

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = await resolveScheduledTasks(c, rowToProgram(programRow));

    const task = (program.tasks || []).find((t) => t.id === taskId);
    if (!task) return c.json({ message: "Tâche introuvable" }, 404);
    if (!isTaskPublished(task)) return c.json({ message: "Cette tâche n'est pas encore publiée" }, 409);

    const assignment = await getOrCreateMissionAssignment(c, programId, volunteerId);
    const finalReportReopened = task.isFinalReport && !!assignment.final_report_reopened_at;

    if (!finalReportReopened && task.dueAt && new Date(task.dueAt) <= new Date()) {
      return c.json({ message: "Le délai de soumission pour cette tâche est dépassé" }, 409);
    }
    if (!finalReportReopened) {
      if (program.missionsFinalizedAt) {
        return c.json({ message: "Les missions de ce programme sont terminées, plus aucune soumission n'est acceptée" }, 409);
      }
      if (isVolunteerMissionClosed(assignment)) {
        return c.json({ message: "Votre mission sur ce programme est terminée, plus aucune soumission n'est possible" }, 409);
      }
    }

    let occurrenceKey = null;
    if (task.recurrence !== "ONCE") {
      if (!occurrenceDate) return c.json({ message: "Échéance requise pour cette tâche" }, 400);
      const due = getDueOccurrences(task, assignment.assigned_at, program.endDate);
      const match = due.find((d) => d.getTime() === startOfDay(occurrenceDate).getTime());
      if (!match) return c.json({ message: "Cette échéance n'est pas (encore) due" }, 400);
      occurrenceKey = match;
    }

    const proofFields = getEffectiveProofFields(task);
    const validationError = validateApplicationResponses(proofFields, responses || {});
    if (validationError) return c.json({ message: validationError }, 400);

    const occurrenceDb = occurrenceDbValue(occurrenceKey);
    const now = new Date().toISOString();
    const existing = await c.env.DB.prepare(
      "SELECT id FROM volunteer_task_submissions WHERE program_id = ? AND volunteer_id = ? AND task_id = ? AND occurrence_date = ?"
    ).bind(programId, volunteerId, taskId, occurrenceDb).first();

    if (existing) {
      await c.env.DB.prepare(
        `UPDATE volunteer_task_submissions SET
           responses = ?, proof_fields_snapshot = ?, status = 'PENDING', submitted_at = ?,
           reviewed_by = NULL, reviewed_at = NULL, review_note = '', updated_at = ?
         WHERE id = ?`
      ).bind(JSON.stringify(responses || {}), JSON.stringify(proofFields), now, now, existing.id).run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO volunteer_task_submissions
         (id, program_id, volunteer_id, task_id, occurrence_date, responses, proof_fields_snapshot,
          status, submitted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
      ).bind(genId(), programId, volunteerId, taskId, occurrenceDb, JSON.stringify(responses || {}), JSON.stringify(proofFields), now, now, now).run();
    }

    return c.json({ message: "Preuve soumise, en attente de validation." }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Protégé (Mon espace) : uploader une image de preuve -------------------- */
// Upload d'image de preuve (Cloudinary, multipart). Mirror de
// controllers/volunteerTaskController.js#uploadProofImage (Express) : une
// image à la fois, le volontaire accumule les URLs côté client avant l'envoi
// final du formulaire (voir POST /:programId/tasks/:taskId au-dessus) — pas
// d'écriture DB ici, uniquement l'upload et le retour de l'URL.
const MAX_PROOF_IMAGE_BYTES = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_PROOF_IMAGE_MIMETYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

taskRouter.post("/upload-proof-image", authMiddleware(), async (c) => {
  try {
    const body = await c.req.parseBody().catch(() => null);
    const file = body?.file;
    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (!ALLOWED_PROOF_IMAGE_MIMETYPES.includes(file.type)) {
      return c.json({ message: "Format d'image non supporté (PNG, JPG, WebP ou GIF uniquement)" }, 400);
    }
    if (file.size > MAX_PROOF_IMAGE_BYTES) {
      return c.json({ message: "Fichier trop volumineux (10 Mo maximum)" }, 400);
    }

    try {
      const uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, {
        folder: "amp-benin/volunteer-tasks",
      });
      return c.json({ url: uploaded.secureUrl }, 201);
    } catch (uploadError) {
      console.error("❌ upload-proof-image (Cloudinary) erreur :", uploadError);
      return c.json({ message: "Échec de l'upload de l'image", error: uploadError.message }, 500);
    }
  } catch (error) {
    console.error("❌ upload-proof-image erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Protégé (Mon espace) : ma progression sur un programme -------------------- */
taskRouter.get("/my-progress/:programId", authMiddleware(), async (c) => {
  try {
    const volunteerId = c.get("user").id;
    const programId = c.req.param("programId");

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = await resolveScheduledTasks(c, rowToProgram(programRow));

    const assignment = await getOrCreateMissionAssignment(c, programId, volunteerId);

    const publishedTasks = getPublishedTasks(program);
    const { results: submissionRows } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_task_submissions WHERE program_id = ? AND volunteer_id = ?"
    ).bind(programId, volunteerId).all();
    const submissions = submissionRows.map(rowToSubmission);
    const submissionByKey = new Map(
      submissions.map((s) => [occurrenceMemoKey(s.taskId, s.occurrenceDate), s])
    );

    const tasks = publishedTasks.map((task) => {
      const due = getDueOccurrences(task, assignment.assigned_at, program.endDate);
      const occurrences = due.map((occurrenceDate) => {
        const submission = submissionByKey.get(occurrenceMemoKey(task.id, occurrenceDate));
        return {
          occurrenceDate,
          status: submission?.status || "TODO",
          responses: submission?.responses || {},
          reviewNote: submission?.reviewNote || "",
          submittedAt: submission?.submittedAt || null,
          reviewedAt: submission?.reviewedAt || null,
        };
      });
      return {
        id: task.id, title: task.title, description: task.description, recurrence: task.recurrence,
        proofFields: getEffectiveProofFields(task),
        publishedAt: task.publishedAt || null,
        dueAt: task.dueAt || null,
        isFinalReport: !!task.isFinalReport,
        displayStyle: task.displayStyle || "STANDARD",
        occurrences,
      };
    });

    const progress = computeProgress(getRegularTasks(program), assignment.assigned_at, program.endDate, submissions);

    return c.json({
      programTitle: program.title,
      brandColor: program.brandColor || "",
      missionValidationThreshold: program.missionValidationThreshold,
      missionStatus: assignment.statut,
      missionClosed: isVolunteerMissionClosed(assignment),
      finalReportReopened: !!assignment.final_report_reopened_at,
      tasks,
      progress,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff (SUPERVISEUR) : programmes qui me sont affectés -------------------- */
taskRouter.get("/my-supervised-programs", authMiddleware(), requireRole("SUPERVISEUR"), async (c) => {
  try {
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT supervised_assignments FROM gestionamp_users WHERE id = ?")
      .bind(user.id)
      .first();
    const assignments = parseJsonSafe(row?.supervised_assignments, []);
    if (assignments.length === 0) return c.json({ items: [] });

    const placeholders = assignments.map(() => "?").join(",");
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, description, location, start_date, end_date FROM volunteer_programs WHERE id IN (${placeholders})`
    ).bind(...assignments.map((a) => a.programId)).all();

    const items = results.map((p) => {
      const assignment = assignments.find((a) => String(a.programId) === String(p.id));
      return {
        programId: p.id, title: p.title, volunteerCount: assignment?.volunteerIds?.length || 0,
        description: p.description, location: p.location, startDate: p.start_date, endDate: p.end_date,
      };
    });

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : file de modération des soumissions -------------------- */
taskRouter.get("/submissions", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.query("programId");
    const status = c.req.query("status");
    if (!programId) return c.json({ message: "programId requis" }, 400);

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = rowToProgram(programRow);

    let volunteerFilter = null;
    if (!canReviewProgram(program, user)) {
      const assignment = await getSupervisorAssignment(c, user, program.id);
      if (!assignment) return c.json({ message: "Vous n'êtes pas autorisé à consulter ce programme" }, 403);
      volunteerFilter = assignment.volunteerIds || [];
    }

    let sql = "SELECT * FROM volunteer_task_submissions WHERE program_id = ?";
    const params = [programId];
    if (status) { sql += " AND status = ?"; params.push(status); }
    if (volunteerFilter) {
      if (volunteerFilter.length === 0) return c.json({ items: [] });
      sql += ` AND volunteer_id IN (${volunteerFilter.map(() => "?").join(",")})`;
      params.push(...volunteerFilter);
    }
    sql += " ORDER BY submitted_at DESC";

    const { results } = await c.env.DB.prepare(sql).bind(...params).all();
    const submissions = results.map(rowToSubmission);

    const volunteerIds = [...new Set(submissions.map((s) => s.volunteerId))];
    let volunteerById = new Map();
    if (volunteerIds.length > 0) {
      try {
        const { results: volunteers } = await c.env.DB.prepare(
          `SELECT id, nom, prenom, email FROM volunteers WHERE id IN (${volunteerIds.map(() => "?").join(",")})`
        ).bind(...volunteerIds).all();
        volunteerById = new Map(volunteers.map((v) => [String(v.id), v]));
      } catch (error) {
        console.error("Erreur lecture volunteers (ignorée) :", error.message);
      }
    }

    const taskById = new Map((program.tasks || []).map((t) => [t.id, t]));

    const { groupNamesByVolunteerId, supervisorNamesByVolunteerId } =
      await resolveGroupAndSupervisorNames(c, programId, volunteerIds);

    const reviewerIds = [...new Set(submissions.filter((s) => s.reviewedBy).map((s) => s.reviewedBy))];
    let reviewerNameById = new Map();
    if (reviewerIds.length > 0) {
      try {
        const { results: reviewers } = await c.env.DB.prepare(
          `SELECT id, name FROM gestionamp_users WHERE id IN (${reviewerIds.map(() => "?").join(",")})`
        ).bind(...reviewerIds).all();
        reviewerNameById = new Map(reviewers.map((r) => [String(r.id), r.name]));
      } catch (error) {
        console.error("Erreur lecture reviewers (ignorée) :", error.message);
      }
    }

    const items = submissions.map((s) => {
      const volunteer = volunteerById.get(String(s.volunteerId));
      const task = taskById.get(s.taskId);
      return {
        ...s,
        volunteerName: volunteer ? `${volunteer.prenom} ${volunteer.nom}` : "Volontaire introuvable",
        volunteerEmail: volunteer?.email || "",
        groupNames: groupNamesByVolunteerId.get(String(s.volunteerId)) || [],
        supervisorNames: supervisorNamesByVolunteerId.get(String(s.volunteerId)) || [],
        taskTitle: task?.title || "Tâche supprimée",
        taskPublishedAt: task?.publishedAt || null,
        taskDueAt: task?.dueAt || null,
        isFinalReport: task?.isFinalReport || false,
        reviewerName: s.reviewedBy ? (reviewerNameById.get(String(s.reviewedBy)) || "Compte supprimé") : "",
        proofFields: s.proofFieldsSnapshot?.length > 0
          ? s.proofFieldsSnapshot
          : task ? getEffectiveProofFields(task) : DEFAULT_PROOF_FIELDS,
      };
    });

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : approuver/rejeter une soumission -------------------- */
async function reviewSubmission(c, newStatus) {
  const user = c.get("user");
  const submissionRow = await c.env.DB.prepare("SELECT * FROM volunteer_task_submissions WHERE id = ?")
    .bind(c.req.param("id"))
    .first();
  if (!submissionRow) return c.json({ message: "Soumission introuvable" }, 404);
  const submission = rowToSubmission(submissionRow);
  if (submission.status !== "PENDING") return c.json({ message: "Cette soumission a déjà été traitée" }, 409);

  const programRow = await getProgramRow(c, submission.programId);
  if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
  const program = rowToProgram(programRow);
  if (!(await canSuperviseVolunteer(c, program, submission.volunteerId, user))) {
    return c.json({ message: "Vous n'êtes pas autorisé à évaluer cette soumission" }, 403);
  }

  const task = (program.tasks || []).find((t) => t.id === submission.taskId);

  const assignment = await getOrCreateMissionAssignment(c, submission.programId, submission.volunteerId);
  const finalReportReopened = task?.isFinalReport && !!assignment.final_report_reopened_at;
  if (isVolunteerMissionClosed(assignment) && !finalReportReopened) {
    return c.json({ message: "La mission de ce volontaire sur ce programme est déjà terminée" }, 409);
  }

  const body = await c.req.json().catch(() => ({}));
  const reviewNote = (body?.reviewNote || "").trim();
  if (newStatus === "REJECTED" && !reviewNote) {
    return c.json({ message: "Une observation expliquant le motif du rejet est requise" }, 400);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE volunteer_task_submissions SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ?, updated_at = ? WHERE id = ?"
  ).bind(newStatus, user.id, now, reviewNote, now, submission.id).run();

  if (newStatus === "APPROVED" && task?.isFinalReport) {
    await c.env.DB.prepare(
      "UPDATE volunteer_mission_assignments SET statut = 'Mission validée', final_report_reopened_at = NULL, updated_at = ? WHERE id = ?"
    ).bind(now, assignment.id).run();
  }

  return c.json({ message: newStatus === "APPROVED" ? "Tâche approuvée" : "Tâche rejetée" });
}

taskRouter.patch("/submissions/:id/accept", authMiddleware(), async (c) => {
  try {
    return await reviewSubmission(c, "APPROVED");
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});
taskRouter.patch("/submissions/:id/reject", authMiddleware(), async (c) => {
  try {
    return await reviewSubmission(c, "REJECTED");
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : note interne sur une soumission -------------------- */
taskRouter.patch("/submissions/:id/internal-note", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const submissionRow = await c.env.DB.prepare("SELECT * FROM volunteer_task_submissions WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!submissionRow) return c.json({ message: "Soumission introuvable" }, 404);
    const submission = rowToSubmission(submissionRow);

    const programRow = await getProgramRow(c, submission.programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = rowToProgram(programRow);
    if (!(await canSuperviseVolunteer(c, program, submission.volunteerId, user))) {
      return c.json({ message: "Vous n'êtes pas autorisé à annoter cette soumission" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const internalNote = (body?.internalNote || "").toString();
    const now = new Date().toISOString();
    await c.env.DB.prepare("UPDATE volunteer_task_submissions SET internal_note = ?, updated_at = ? WHERE id = ?")
      .bind(internalNote, now, submission.id)
      .run();

    return c.json({ message: "Note enregistrée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : progression de tous les volontaires d'un programme -------------------- */
taskRouter.get("/programs/:programId/progress", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = await resolveScheduledTasks(c, rowToProgram(programRow));
    const regularTasks = getRegularTasks(program);

    let volunteerFilter = null;
    if (!canReviewProgram(program, user)) {
      const assignment = await getSupervisorAssignment(c, user, program.id);
      if (!assignment) return c.json({ message: "Vous n'êtes pas autorisé à consulter ce programme" }, 403);
      volunteerFilter = assignment.volunteerIds || [];
      if (volunteerFilter.length === 0) {
        return c.json({ items: [], missionValidationThreshold: program.missionValidationThreshold });
      }
    }

    const { results: assignmentRows } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_mission_assignments WHERE program_id = ?"
    ).bind(programId).all();
    let assignments = assignmentRows;
    if (volunteerFilter) {
      const filterSet = new Set(volunteerFilter.map(String));
      assignments = assignments.filter((a) => filterSet.has(String(a.volunteer_id)));
    }
    if (assignments.length === 0) {
      return c.json({ items: [], missionValidationThreshold: program.missionValidationThreshold });
    }

    const volunteerIds = assignments.map((a) => a.volunteer_id);
    let volunteerById = new Map();
    try {
      const { results: volunteers } = await c.env.DB.prepare(
        `SELECT id, nom, prenom, email, telephone FROM volunteers WHERE id IN (${volunteerIds.map(() => "?").join(",")})`
      ).bind(...volunteerIds).all();
      volunteerById = new Map(volunteers.map((v) => [String(v.id), v]));
    } catch (error) {
      console.error("Erreur lecture volunteers (ignorée) :", error.message);
    }

    const { results: allSubmissionRows } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_task_submissions WHERE program_id = ?"
    ).bind(programId).all();
    const allSubmissions = allSubmissionRows.map(rowToSubmission);
    const submissionsByVolunteer = new Map();
    allSubmissions.forEach((s) => {
      const key = String(s.volunteerId);
      if (!submissionsByVolunteer.has(key)) submissionsByVolunteer.set(key, []);
      submissionsByVolunteer.get(key).push(s);
    });

    const { groupNamesByVolunteerId, supervisorNamesByVolunteerId } =
      await resolveGroupAndSupervisorNames(c, programId, volunteerIds);

    const items = assignments.map((a) => {
      const volunteer = volunteerById.get(String(a.volunteer_id));
      const submissions = submissionsByVolunteer.get(String(a.volunteer_id)) || [];
      const progress = computeProgress(regularTasks, a.assigned_at, program.endDate, submissions);
      return {
        volunteerId: a.volunteer_id,
        nom: volunteer?.nom || "",
        prenom: volunteer?.prenom || "",
        email: volunteer?.email || "",
        telephone: volunteer?.telephone || "",
        groupNames: groupNamesByVolunteerId.get(String(a.volunteer_id)) || [],
        supervisorNames: supervisorNamesByVolunteerId.get(String(a.volunteer_id)) || [],
        statut: a.statut,
        progress,
      };
    });

    return c.json({ items, missionValidationThreshold: program.missionValidationThreshold });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : terminer les missions d'un programme (irréversible) -------------------- */
taskRouter.post("/programs/:programId/finalize", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = rowToProgram(programRow);
    if (!canReviewProgram(program, user)) return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    if (program.missionsFinalizedAt) {
      return c.json({ message: "Les missions de ce programme ont déjà été terminées" }, 409);
    }

    const finalReportTask = getPublishedTasks(program).find((t) => t.isFinalReport);
    if (finalReportTask?.dueAt && new Date(finalReportTask.dueAt) > new Date()) {
      return c.json({ message: "Le délai de soumission du rapport final n'est pas encore passé" }, 409);
    }

    const regularTasks = getRegularTasks(program);
    if (regularTasks.length === 0) {
      return c.json({ message: "Ce programme n'a aucune tâche publiée à évaluer" }, 400);
    }

    const { results: assignmentRows } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_mission_assignments WHERE program_id = ? AND statut = 'Non disponible'"
    ).bind(programId).all();

    let validated = 0;
    let refused = 0;
    const now = new Date().toISOString();

    for (const a of assignmentRows) {
      const { results: submissionRows } = await c.env.DB.prepare(
        "SELECT * FROM volunteer_task_submissions WHERE program_id = ? AND volunteer_id = ?"
      ).bind(programId, a.volunteer_id).all();
      const submissions = submissionRows.map(rowToSubmission);
      const { percent } = computeProgress(regularTasks, a.assigned_at, program.endDate, submissions);

      const nextStatut = percent >= program.missionValidationThreshold ? "Mission validée" : "Refusé";
      if (nextStatut === "Mission validée") validated += 1; else refused += 1;

      await c.env.DB.prepare("UPDATE volunteer_mission_assignments SET statut = ?, updated_at = ? WHERE id = ?")
        .bind(nextStatut, now, a.id)
        .run();
    }

    await c.env.DB.prepare("UPDATE volunteer_programs SET missions_finalized_at = ?, updated_at = ? WHERE id = ?")
      .bind(now, now, programId)
      .run();

    return c.json({ validated, refused });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff (ADMIN/EDITOR) : réactiver le rapport final pour certains volontaires -------------------- */
taskRouter.post("/programs/:programId/reactivate-final-report", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const programId = c.req.param("programId");

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = rowToProgram(programRow);
    if (!canReviewProgram(program, user)) return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);

    const finalReportTask = (program.tasks || []).find((t) => t.isFinalReport);
    if (!finalReportTask) {
      return c.json({ message: 'Ce programme n\'a pas de tâche "rapport de fin de mission"' }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const { volunteerIds, groupId } = body || {};
    const targetIds = new Set((Array.isArray(volunteerIds) ? volunteerIds : []).map(String));

    if (groupId) {
      try {
        const group = await c.env.DB.prepare(
          "SELECT application_ids FROM volunteer_application_groups WHERE id = ? AND program_id = ?"
        ).bind(groupId, programId).first();
        if (!group) return c.json({ message: "Groupe introuvable" }, 404);
        const applicationIds = parseJsonSafe(group.application_ids, []);
        if (applicationIds.length > 0) {
          const { results: applications } = await c.env.DB.prepare(
            `SELECT volunteer_id FROM volunteer_applications WHERE id IN (${applicationIds.map(() => "?").join(",")})`
          ).bind(...applicationIds).all();
          applications.forEach((a) => { if (a.volunteer_id) targetIds.add(String(a.volunteer_id)); });
        }
      } catch (error) {
        console.error("Erreur résolution groupe (ignorée) :", error.message);
      }
    }

    if (targetIds.size === 0) return c.json({ message: "Aucun volontaire ciblé" }, 400);

    let reactivated = 0;
    const now = new Date().toISOString();
    for (const volunteerId of targetIds) {
      const assignment = await getMissionAssignment(c, programId, volunteerId);
      if (!assignment) continue; // volontaire jamais rattaché à ce programme (aucune affectation à réactiver)
      await c.env.DB.prepare(
        "UPDATE volunteer_mission_assignments SET final_report_reopened_at = ?, updated_at = ? WHERE id = ?"
      ).bind(now, now, assignment.id).run();
      reactivated += 1;
    }

    return c.json({ reactivated });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { taskRouter };
