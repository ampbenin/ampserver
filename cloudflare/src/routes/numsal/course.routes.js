import { Hono } from "hono";
import bcrypt from "bcryptjs";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/numsal/courseController.js + routes/numsal/courseRoutes.js
// (Express/Mongoose) vers Cloudflare D1. Plateforme NumSAL — INDÉPENDANTE de
// gestionamp. Tables : numsal_courses, numsal_applications, numsal_enrollments
// (migration 0020_numsal_courses.sql). Toutes les relations (trainer_id,
// tutor_ids, reviewed_by, learner_id...) sont des IDs bruts TEXT vers
// numsal_users, résolus par requête séparée plutôt que par JOIN SQL — même
// choix que le reste de ce portage (échelle attendue : une poignée de
// formateurs/tuteurs par programme).
//
// Secret JWT : authMiddleware() est appelé ici SANS argument, exactement
// comme dans numsal/auth.routes.js déjà en prod (change-password) — à
// vérifier par le chef d'équipe si c.env.NUMSAL_JWT_SECRET doit être passé
// explicitement plutôt que de retomber sur c.env.JWT_SECRET (voir
// middleware/auth.js) ; non corrigé ici pour rester cohérent avec le seul
// autre point d'usage existant de ce middleware côté NumSAL.
//
// OMIS DANS CE PORTAGE :
// - authLimiter (limite de tentatives sur /apply) : même limitation que
//   gestionamp/numsal auth.routes.js, pas de Durable Object/KV dans ce
//   portage initial.
// - Pas de tâche planifiée dans ce projet : closeExpiredCourses() est donc
//   appelée au début de chaque route qui lit/liste des programmes, comme
//   côté Express.
// - coverImageUrl est un champ texte (URL déjà hébergée ailleurs), jamais un
//   upload binaire dans courseController.js d'origine : aucun endpoint
//   d'upload de fichier n'existe dans ce module, donc aucun stub 501
//   n'est nécessaire ici (contrairement à partner-logo dans
//   gestionamp/user.routes.js).

const courseRouter = new Hono();

const MODALITY_LABELS = { ONLINE: "En ligne", IN_PERSON: "Présentiel", HYBRID: "Hybride" };
const CONDITIONAL_TRIGGER_TYPES = ["SELECT", "CHECKBOX"];

const DEFAULT_BUILTIN_FIELDS = [
  {
    id: "applicantName", label: "Quel est votre nom complet ?", type: "TEXT",
    required: true, locked: true, options: [], validation: {}, conditional: { fieldId: "", values: [] },
  },
  {
    id: "applicantEmail", label: "Quelle est votre adresse email ?", type: "EMAIL",
    required: true, locked: true, options: [], validation: {}, conditional: { fieldId: "", values: [] },
  },
  {
    id: "applicantPhone", label: "Un numéro de téléphone pour vous joindre ?", type: "PHONE",
    required: false, locked: false, options: [], validation: {}, conditional: { fieldId: "", values: [] },
  },
];
const LOCKED_BUILTIN_FIELDS = DEFAULT_BUILTIN_FIELDS.filter((f) => f.locked);

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function isValidHexColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

/* --- Logique de formulaire de candidature, portée telle quelle depuis
   utils/applicationFormLogic.js (Express), inline ici faute de livrable
   "utils" autorisé pour cette tâche. --- */

function ensureBuiltinFields(fields, builtinFields) {
  const existingIds = new Set((fields || []).map((f) => f.id));
  const missing = builtinFields.filter((f) => !existingIds.has(f.id));
  return missing.length ? [...missing, ...(fields || [])] : fields || [];
}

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

function validateFormFieldsDefinition(fields, lockedBuiltinFields) {
  const ids = new Set();
  for (const f of fields) {
    if (!f.id || !f.label || !f.type) {
      return "Chaque champ doit avoir un identifiant, un libellé et un type";
    }
    if (ids.has(f.id)) return `Identifiant de champ dupliqué : ${f.id}`;
    ids.add(f.id);
  }

  for (const builtin of lockedBuiltinFields) {
    const field = fields.find((f) => f.id === builtin.id);
    if (!field) {
      return `Le champ "${builtin.label}" est indispensable et ne peut pas être supprimé`;
    }
    if (field.type !== builtin.type) {
      return `Le type du champ "${field.label}" ne peut pas être modifié`;
    }
    if (!field.required) {
      return `Le champ "${field.label}" doit rester obligatoire`;
    }
    if (field.conditional?.fieldId) {
      return `Le champ "${field.label}" doit toujours rester visible (pas de condition d'affichage)`;
    }
  }

  const byId = new Map(fields.map((f) => [f.id, f]));
  const indexById = new Map(fields.map((f, idx) => [f.id, idx]));

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f.conditional?.fieldId) continue;

    if (f.conditional.fieldId === f.id) {
      return `Le champ "${f.label}" ne peut pas dépendre de lui-même`;
    }

    const parent = byId.get(f.conditional.fieldId);
    if (!parent) {
      return `Le champ "${f.label}" dépend d'un champ introuvable`;
    }
    if (!CONDITIONAL_TRIGGER_TYPES.includes(parent.type)) {
      return `Le champ "${f.label}" ne peut dépendre que d'une liste déroulante ou d'une case à cocher`;
    }
    if (!Array.isArray(f.conditional.values) || f.conditional.values.length === 0) {
      return `Le champ "${f.label}" doit préciser au moins une valeur déclenchante`;
    }
    if (indexById.get(f.conditional.fieldId) >= i) {
      return `Le champ "${f.label}" doit être placé après « ${parent.label} » dans le formulaire`;
    }
  }

  return null;
}

function validateApplicationResponses(fields, responses) {
  const fieldsById = new Map(fields.map((f) => [f.id, f]));

  for (const field of fields) {
    if (!isFieldVisible(field, responses, fieldsById)) continue;

    const value = responses?.[field.id];
    const isEmpty = field.type === "IMAGE"
      ? !Array.isArray(value) || value.length === 0
      : value === undefined || value === null || value === "";

    if (field.required && isEmpty) {
      return `Le champ "${field.label}" est requis`;
    }
    if (isEmpty) continue;

    const v = field.validation || {};

    if (["TEXT", "TEXTAREA", "EMAIL", "PHONE"].includes(field.type)) {
      const str = String(value);
      if (v.minLength && str.length < v.minLength) {
        return `"${field.label}" doit contenir au moins ${v.minLength} caractères`;
      }
      if (v.maxLength && str.length > v.maxLength) {
        return `"${field.label}" doit contenir au plus ${v.maxLength} caractères`;
      }
      if (v.pattern) {
        try {
          if (!new RegExp(v.pattern).test(str)) {
            return `"${field.label}" ne respecte pas le format attendu`;
          }
        } catch {
          // pattern invalide côté gestionnaire du programme : ignoré plutôt que de bloquer le candidat
        }
      }
      if (field.type === "EMAIL" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str)) {
        return `"${field.label}" doit être un email valide`;
      }
    }

    if (field.type === "NUMBER") {
      const num = Number(value);
      if (Number.isNaN(num)) return `"${field.label}" doit être un nombre`;
      if (v.min !== null && v.min !== undefined && num < v.min) {
        return `"${field.label}" doit être supérieur ou égal à ${v.min}`;
      }
      if (v.max !== null && v.max !== undefined && num > v.max) {
        return `"${field.label}" doit être inférieur ou égal à ${v.max}`;
      }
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
      if (v.maxImages && value.length > v.maxImages) {
        return `"${field.label}" accepte au maximum ${v.maxImages} photo(s)`;
      }
    }

    if (field.type === "FILE" && typeof value !== "string") {
      return `"${field.label}" doit être un fichier valide`;
    }
  }
  return null;
}

function validateLessonPayload(lesson) {
  if (!lesson.title || !lesson.contentType) {
    return "title et contentType requis";
  }
  if (lesson.contentType === "TEXT" && !lesson.contentBody) {
    return "contentBody requis pour une leçon de type TEXT";
  }
  if (lesson.contentType !== "TEXT" && !lesson.contentUrl) {
    return "contentUrl requis pour ce type de leçon";
  }
  return null;
}

/* --- Mapping ligne D1 <-> objet JS --- */

function parseJsonSafe(text, fallback) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function rowToCourse(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    description: row.description,
    trainerId: row.trainer_id,
    status: row.status,
    coverImageUrl: row.cover_image_url,
    lessons: parseJsonSafe(row.lessons, []),
    brandColor: row.brand_color,
    duration: row.duration,
    applicationDeadline: row.application_deadline,
    featuredOnHome: !!row.featured_on_home,
    modality: row.modality,
    accessMode: row.access_mode,
    tutorIds: parseJsonSafe(row.tutor_ids, []),
    admissionInstructions: row.admission_instructions,
    contactWhatsapp: row.contact_whatsapp,
    contactEmail: row.contact_email,
    applicationForm: parseJsonSafe(row.application_form, { fields: [], estimatedDuration: "" }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToApplication(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    courseId: row.course_id,
    applicantName: row.applicant_name,
    applicantEmail: row.applicant_email,
    applicantPhone: row.applicant_phone,
    responses: parseJsonSafe(row.responses, {}),
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getCourseRow(c, id) {
  return c.env.DB.prepare("SELECT * FROM numsal_courses WHERE id = ?").bind(id).first();
}

/* Fait passer au statut CLOSED tout programme PUBLISHED dont la date limite
   de candidature est dépassée — appelée au début de chaque route qui
   lit/liste des programmes, comme côté Express (pas de tâche planifiée dans
   ce portage Workers non plus). */
async function closeExpiredCourses(c) {
  await c.env.DB.prepare(
    `UPDATE numsal_courses SET status = 'CLOSED', updated_at = ?
     WHERE status = 'PUBLISHED' AND application_deadline IS NOT NULL AND application_deadline < ?`
  )
    .bind(new Date().toISOString(), new Date().toISOString())
    .run();
}

function canReviewCourse(course, user) {
  if (user.role === "ADMIN") return true;
  if (course.trainerId === user.id) return true;
  return (course.tutorIds || []).some((id) => id === user.id);
}

/* ADMIN peut éditer/gérer n'importe quel cours ; un formateur reste limité
   aux siens (vérifié par trainer_id). */
async function findEditableCourseRow(c, courseId, user) {
  if (user.role === "ADMIN") return getCourseRow(c, courseId);
  return c.env.DB.prepare("SELECT * FROM numsal_courses WHERE id = ? AND trainer_id = ?")
    .bind(courseId, user.id)
    .first();
}

async function sendResendEmail(c, { to, subject, text, html }) {
  // Même pattern que numsal/auth.routes.js : pas de SDK `resend` npm (non
  // vérifié compatible Workers), appel HTTP direct.
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: c.env.RESEND_FROM_EMAIL || "NumSAL <onboarding@resend.dev>",
      to,
      subject,
      text,
      html,
    }),
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* Équivalent simplifié de renderContactBlockText/renderNumsalEmail
   (utils/emailTemplates.js côté Express) — pas porté en tant que module
   partagé dans ce livrable (hors périmètre : touche d'autres domaines
   NumSAL), reproduit ici au minimum nécessaire pour ces deux emails. */
function contactBlockText(course) {
  const lines = [];
  if (course.contactWhatsapp) lines.push(`WhatsApp : ${course.contactWhatsapp}`);
  if (course.contactEmail) lines.push(`Email : ${course.contactEmail}`);
  return lines.length ? `\nUne question ? ${lines.join(" — ")}` : "";
}

const requireFormateur = [authMiddleware(), requireRole("FORMATEUR")];
const requireFormateurOrAdmin = [authMiddleware(), requireRole("FORMATEUR", "ADMIN")];
const requireTuteur = [authMiddleware(), requireRole("TUTEUR")];

/* -------------------- Public : catalogue des cours publiés -------------------- */
courseRouter.get("/", async (c) => {
  try {
    await closeExpiredCourses(c);
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, description, cover_image_url, trainer_id, lessons, created_at,
              modality, access_mode, featured_on_home, duration, application_deadline
       FROM numsal_courses WHERE status = 'PUBLISHED' ORDER BY created_at DESC`
    ).all();

    const trainerIds = [...new Set(results.map((r) => r.trainer_id))];
    let trainersById = {};
    if (trainerIds.length) {
      const placeholders = trainerIds.map(() => "?").join(",");
      const { results: trainers } = await c.env.DB.prepare(
        `SELECT id, name FROM numsal_users WHERE id IN (${placeholders})`
      )
        .bind(...trainerIds)
        .all();
      trainersById = Object.fromEntries(trainers.map((t) => [t.id, t]));
    }

    const items = results.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      coverImageUrl: r.cover_image_url,
      trainer: trainersById[r.trainer_id] || null,
      lessonCount: parseJsonSafe(r.lessons, []).length,
      createdAt: r.created_at,
      modality: r.modality,
      accessMode: r.access_mode,
      featuredOnHome: !!r.featured_on_home,
      duration: r.duration,
      applicationDeadline: r.application_deadline,
    }));

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Public : schéma du formulaire de candidature -------------------- */
courseRouter.get("/:id/application-form", async (c) => {
  try {
    await closeExpiredCourses(c);
    const row = await getCourseRow(c, c.req.param("id"));
    const course = rowToCourse(row);

    if (!course || course.status === "DRAFT" || course.status === "ARCHIVED") {
      return c.json({ message: "Programme introuvable" }, 404);
    }
    if (course.status === "CLOSED") {
      return c.json({ message: "Les candidatures pour ce programme sont closes (date limite dépassée)." }, 400);
    }
    if (course.accessMode !== "APPLICATION") {
      return c.json({ message: "Ce programme est en accès direct, aucune candidature n'est nécessaire" }, 400);
    }

    const trainer = await c.env.DB.prepare("SELECT name FROM numsal_users WHERE id = ?")
      .bind(course.trainerId)
      .first();

    return c.json({
      title: course.title,
      description: course.description,
      modality: course.modality,
      trainerName: trainer?.name || "",
      admissionInstructions: course.admissionInstructions || "",
      lessonCount: (course.lessons || []).length,
      duration: course.duration || "",
      applicationDeadline: course.applicationDeadline,
      brandColor: course.brandColor || "",
      estimatedDuration: course.applicationForm?.estimatedDuration || "",
      fields: ensureBuiltinFields(course.applicationForm?.fields, DEFAULT_BUILTIN_FIELDS),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Public : postuler à un programme sur candidature -------------------- */
courseRouter.post("/:id/apply", async (c) => {
  try {
    await closeExpiredCourses(c);
    const row = await getCourseRow(c, c.req.param("id"));
    const course = rowToCourse(row);

    if (!course || course.status === "DRAFT" || course.status === "ARCHIVED") {
      return c.json({ message: "Programme introuvable" }, 404);
    }
    if (course.status === "CLOSED") {
      return c.json({ message: "Les candidatures pour ce programme sont closes (date limite dépassée)." }, 400);
    }
    if (course.accessMode !== "APPLICATION") {
      return c.json({ message: "Ce programme est en accès direct, aucune candidature n'est nécessaire" }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const { applicantName, applicantEmail, applicantPhone, responses } = body;
    if (!applicantName || !applicantEmail) {
      return c.json({ message: "Nom et email requis" }, 400);
    }

    const validationError = validateApplicationResponses(
      course.applicationForm?.fields || [],
      { ...(responses || {}), applicantName, applicantEmail, applicantPhone }
    );
    if (validationError) return c.json({ message: validationError }, 400);

    const existing = await c.env.DB.prepare(
      "SELECT id FROM numsal_applications WHERE course_id = ? AND applicant_email = ?"
    )
      .bind(course.id, applicantEmail)
      .first();
    if (existing) {
      return c.json({ message: "Vous avez déjà postulé à ce programme" }, 409);
    }

    const id = genId();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO numsal_applications
       (id, course_id, applicant_name, applicant_email, applicant_phone, responses, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
    )
      .bind(id, course.id, applicantName, applicantEmail, applicantPhone || "", JSON.stringify(responses || {}), now, now)
      .run();

    const modalityLabel = MODALITY_LABELS[course.modality] || course.modality;
    try {
      await sendResendEmail(c, {
        to: applicantEmail,
        subject: `Candidature reçue — ${course.title}`,
        text: [
          `Bonjour ${applicantName},`,
          ``,
          `Nous avons bien reçu votre candidature au programme "${course.title}" (${modalityLabel}).`,
          `Notre équipe va l'examiner et vous serez averti(e) par email si votre profil est retenu.`,
          ``,
          `Merci de votre intérêt pour NumSAL !`,
          contactBlockText(course),
        ].join("\n"),
        html: [
          `<p>Bonjour ${escapeHtml(applicantName)},</p>`,
          `<p>Nous avons bien reçu votre candidature au programme <strong>${escapeHtml(course.title)}</strong> (${escapeHtml(modalityLabel)}).</p>`,
          `<p>Notre équipe va l'examiner et vous serez averti(e) par email si votre profil est retenu.</p>`,
          `<p>Merci de votre intérêt pour NumSAL !</p>`,
        ].join(""),
      });
    } catch (mailError) {
      console.error("Erreur envoi email de réception de candidature NumSAL:", mailError.message);
    }

    return c.json({ message: "Candidature envoyée avec succès", id }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur : mes cours -------------------- */
courseRouter.get("/mine", ...requireFormateur, async (c) => {
  try {
    const user = c.get("user");
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_courses WHERE trainer_id = ? ORDER BY created_at DESC"
    )
      .bind(user.id)
      .all();
    return c.json({ items: results.map(rowToCourse) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Tuteur : programmes qui me sont rattachés -------------------- */
courseRouter.get("/to-review", ...requireTuteur, async (c) => {
  try {
    const user = c.get("user");
    const { results } = await c.env.DB.prepare(
      "SELECT id, title, modality, tutor_ids FROM numsal_courses WHERE access_mode = 'APPLICATION' ORDER BY created_at DESC"
    ).all();
    // Pas de JOIN/recherche JSON native fiable sur tutor_ids en D1 : filtre en
    // mémoire après lecture, cohérent avec l'échelle attendue (une poignée de
    // programmes par tuteur).
    const items = results
      .filter((r) => parseJsonSafe(r.tutor_ids, []).includes(user.id))
      .map((r) => ({ id: r.id, title: r.title, modality: r.modality }));
    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur ou ADMIN : créer un cours -------------------- */
courseRouter.post("/", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const {
      title, description, coverImageUrl, status, modality, accessMode,
      trainerId, featuredOnHome, duration, applicationDeadline, brandColor,
    } = body;

    if (!title) return c.json({ message: "Titre requis" }, 400);
    if (brandColor && !isValidHexColor(brandColor)) {
      return c.json({ message: "Couleur invalide (format attendu : #RRGGBB)" }, 400);
    }

    let ownerId = user.id;
    if (user.role === "ADMIN") {
      if (!trainerId) {
        return c.json({ message: "Veuillez choisir le formateur responsable du programme" }, 400);
      }
      const trainer = await c.env.DB.prepare(
        "SELECT id FROM numsal_users WHERE id = ? AND role = 'FORMATEUR'"
      )
        .bind(trainerId)
        .first();
      if (!trainer) return c.json({ message: "Formateur introuvable" }, 400);
      ownerId = trainerId;
    }

    const id = genId();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO numsal_courses
       (id, title, description, trainer_id, status, cover_image_url, lessons, brand_color, duration,
        application_deadline, featured_on_home, modality, access_mode, tutor_ids, application_form,
        created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`
    )
      .bind(
        id,
        title,
        description || "",
        ownerId,
        status === "PUBLISHED" ? "PUBLISHED" : "DRAFT",
        coverImageUrl || "",
        brandColor || "",
        duration || "",
        applicationDeadline || null,
        featuredOnHome ? 1 : 0,
        ["ONLINE", "IN_PERSON", "HYBRID"].includes(modality) ? modality : "ONLINE",
        accessMode === "OPEN" ? "OPEN" : "APPLICATION",
        JSON.stringify({ fields: [], estimatedDuration: "" }),
        now,
        now
      )
      .run();

    const created = await getCourseRow(c, id);
    return c.json(rowToCourse(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Authentifié : détail complet d'un cours -------------------- */
courseRouter.get("/:id", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    await closeExpiredCourses(c);
    const row = await getCourseRow(c, c.req.param("id"));
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    const isOwner = course.trainerId === user.id;
    const isAdmin = user.role === "ADMIN";

    if (!isOwner && !isAdmin) {
      const enrolled = await c.env.DB.prepare(
        "SELECT id FROM numsal_enrollments WHERE learner_id = ? AND course_id = ?"
      )
        .bind(user.id, course.id)
        .first();
      if (!enrolled) {
        return c.json({ message: "Vous devez être inscrit à ce cours pour y accéder" }, 403);
      }
    }

    course.applicationForm = {
      ...course.applicationForm,
      fields: ensureBuiltinFields(course.applicationForm?.fields, DEFAULT_BUILTIN_FIELDS),
    };

    return c.json(course);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur propriétaire ou ADMIN : modifier les métadonnées -------------------- */
courseRouter.put("/:id", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await findEditableCourseRow(c, id, user);
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    const body = await c.req.json().catch(() => ({}));
    const {
      title, description, coverImageUrl, status,
      modality, accessMode, admissionInstructions, applicationFormFields,
      contactWhatsapp, contactEmail, featuredOnHome, trainerId, estimatedDuration,
      duration, applicationDeadline, brandColor,
    } = body;

    if (brandColor && !isValidHexColor(brandColor)) {
      return c.json({ message: "Couleur invalide (format attendu : #RRGGBB)" }, 400);
    }

    if (title !== undefined) course.title = title;
    if (description !== undefined) course.description = description;
    if (coverImageUrl !== undefined) course.coverImageUrl = coverImageUrl;
    if (status !== undefined) course.status = status;
    if (modality !== undefined) course.modality = modality;
    if (accessMode !== undefined) course.accessMode = accessMode;
    if (admissionInstructions !== undefined) course.admissionInstructions = admissionInstructions;
    if (contactWhatsapp !== undefined) course.contactWhatsapp = contactWhatsapp;
    if (contactEmail !== undefined) course.contactEmail = contactEmail;
    if (featuredOnHome !== undefined) course.featuredOnHome = !!featuredOnHome;
    if (duration !== undefined) course.duration = duration;
    if (applicationDeadline !== undefined) course.applicationDeadline = applicationDeadline || null;
    if (brandColor !== undefined) course.brandColor = brandColor;

    // Réattribuer le formateur responsable est réservé à l'ADMIN.
    if (trainerId !== undefined && trainerId !== course.trainerId) {
      if (user.role !== "ADMIN") {
        return c.json({ message: "Seul un administrateur peut réattribuer le formateur responsable" }, 403);
      }
      const trainer = await c.env.DB.prepare(
        "SELECT id FROM numsal_users WHERE id = ? AND role = 'FORMATEUR'"
      )
        .bind(trainerId)
        .first();
      if (!trainer) return c.json({ message: "Formateur introuvable" }, 400);
      course.trainerId = trainerId;
    }

    if (estimatedDuration !== undefined) {
      course.applicationForm.estimatedDuration = estimatedDuration;
    }
    if (Array.isArray(applicationFormFields)) {
      const defError = validateFormFieldsDefinition(applicationFormFields, LOCKED_BUILTIN_FIELDS);
      if (defError) return c.json({ message: defError }, 400);
      course.applicationForm.fields = applicationFormFields;
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE numsal_courses SET
         title = ?, description = ?, trainer_id = ?, status = ?, cover_image_url = ?, brand_color = ?,
         duration = ?, application_deadline = ?, featured_on_home = ?, modality = ?, access_mode = ?,
         admission_instructions = ?, contact_whatsapp = ?, contact_email = ?, application_form = ?,
         updated_at = ?
       WHERE id = ?`
    )
      .bind(
        course.title,
        course.description,
        course.trainerId,
        course.status,
        course.coverImageUrl,
        course.brandColor,
        course.duration,
        course.applicationDeadline,
        course.featuredOnHome ? 1 : 0,
        course.modality,
        course.accessMode,
        course.admissionInstructions,
        course.contactWhatsapp,
        course.contactEmail,
        JSON.stringify(course.applicationForm),
        now,
        course.id
      )
      .run();

    const updated = await getCourseRow(c, course.id);
    return c.json(rowToCourse(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur propriétaire ou ADMIN : supprimer un cours -------------------- */
courseRouter.delete("/:id", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await findEditableCourseRow(c, id, user);
    if (!row) return c.json({ message: "Cours introuvable" }, 404);

    const hasEnrollments = await c.env.DB.prepare(
      "SELECT id FROM numsal_enrollments WHERE course_id = ?"
    )
      .bind(id)
      .first();
    if (hasEnrollments) {
      return c.json({ message: "Impossible de supprimer : des apprenants sont déjà inscrits à ce cours" }, 409);
    }

    await c.env.DB.prepare("DELETE FROM numsal_courses WHERE id = ?").bind(id).run();
    return c.json({ success: true, message: "Cours supprimé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur propriétaire ou ADMIN : ajouter une leçon -------------------- */
courseRouter.post("/:id/lessons", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await findEditableCourseRow(c, id, user);
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    const body = await c.req.json().catch(() => ({}));
    const error = validateLessonPayload(body);
    if (error) return c.json({ message: error }, 400);

    const { title, contentType, contentBody, contentUrl } = body;
    const order = course.lessons.length
      ? Math.max(...course.lessons.map((l) => l.order)) + 1
      : 0;

    const newLessonId = genId();
    course.lessons.push({
      id: newLessonId,
      _id: newLessonId,
      title,
      contentType,
      contentBody: contentBody || "",
      contentUrl: contentUrl || "",
      order,
    });

    const now = new Date().toISOString();
    await c.env.DB.prepare("UPDATE numsal_courses SET lessons = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(course.lessons), now, course.id)
      .run();

    const updated = await getCourseRow(c, course.id);
    return c.json(rowToCourse(updated), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur propriétaire ou ADMIN : réordonner les leçons -------------------- */
/* Body: { lessonIds: ["<id dans le nouvel ordre>", ...] } */
courseRouter.put("/:id/lessons/reorder", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await findEditableCourseRow(c, id, user);
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    const body = await c.req.json().catch(() => ({}));
    const { lessonIds } = body;
    if (!Array.isArray(lessonIds) || lessonIds.length !== course.lessons.length) {
      return c.json({ message: "lessonIds doit contenir exactement toutes les leçons du cours" }, 400);
    }

    const lessonsById = new Map(course.lessons.map((l) => [l.id, l]));
    lessonIds.forEach((lessonId, index) => {
      const lesson = lessonsById.get(lessonId);
      if (lesson) lesson.order = index;
    });

    const now = new Date().toISOString();
    await c.env.DB.prepare("UPDATE numsal_courses SET lessons = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(course.lessons), now, course.id)
      .run();

    const updated = await getCourseRow(c, course.id);
    return c.json(rowToCourse(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur propriétaire ou ADMIN : modifier une leçon -------------------- */
courseRouter.put("/:id/lessons/:lessonId", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await findEditableCourseRow(c, id, user);
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    const lessonId = c.req.param("lessonId");
    const lesson = course.lessons.find((l) => l.id === lessonId);
    if (!lesson) return c.json({ message: "Leçon introuvable" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const merged = { ...lesson, ...body };
    const error = validateLessonPayload(merged);
    if (error) return c.json({ message: error }, 400);

    ["title", "contentType", "contentBody", "contentUrl"].forEach((field) => {
      if (body[field] !== undefined) lesson[field] = body[field];
    });

    const now = new Date().toISOString();
    await c.env.DB.prepare("UPDATE numsal_courses SET lessons = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(course.lessons), now, course.id)
      .run();

    const updated = await getCourseRow(c, course.id);
    return c.json(rowToCourse(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur propriétaire ou ADMIN : supprimer une leçon -------------------- */
courseRouter.delete("/:id/lessons/:lessonId", ...requireFormateurOrAdmin, async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await findEditableCourseRow(c, id, user);
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    const lessonId = c.req.param("lessonId");
    const lessonExists = course.lessons.some((l) => l.id === lessonId);
    if (!lessonExists) return c.json({ message: "Leçon introuvable" }, 404);

    course.lessons = course.lessons.filter((l) => l.id !== lessonId);

    const now = new Date().toISOString();
    await c.env.DB.prepare("UPDATE numsal_courses SET lessons = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(course.lessons), now, course.id)
      .run();

    const updated = await getCourseRow(c, course.id);
    return c.json(rowToCourse(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur/tuteur rattaché/ADMIN : lister les candidatures -------------------- */
courseRouter.get("/:id/applications", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const row = await getCourseRow(c, c.req.param("id"));
    if (!row) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(row);

    if (!canReviewCourse(course, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à consulter les candidatures de ce programme" }, 403);
    }

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_applications WHERE course_id = ? ORDER BY created_at DESC"
    )
      .bind(course.id)
      .all();

    return c.json({ items: results.map(rowToApplication) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur/tuteur rattaché/ADMIN : accepter une candidature -------------------- */
/* Crée (ou réutilise) le compte apprenant, l'inscription au cours, et envoie l'email d'admission. */
courseRouter.patch("/:id/applications/:applicationId/accept", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const courseRow = await getCourseRow(c, c.req.param("id"));
    if (!courseRow) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(courseRow);

    if (!canReviewCourse(course, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à évaluer ce programme" }, 403);
    }

    const application = await c.env.DB.prepare(
      "SELECT * FROM numsal_applications WHERE id = ? AND course_id = ?"
    )
      .bind(c.req.param("applicationId"), course.id)
      .first();
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (application.status !== "PENDING") {
      return c.json({ message: "Cette candidature a déjà été traitée" }, 409);
    }

    let learner = await c.env.DB.prepare("SELECT * FROM numsal_users WHERE email = ?")
      .bind(application.applicant_email)
      .first();
    let isNewAccount = false;
    let tempPassword = null;
    const now = new Date().toISOString();

    if (!learner) {
      tempPassword = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const hashed = await bcrypt.hash(tempPassword, 10);
      const learnerId = genId();
      await c.env.DB.prepare(
        `INSERT INTO numsal_users (id, name, email, password, role, must_change_password, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'APPRENANT', 1, 1, ?, ?)`
      )
        .bind(learnerId, application.applicant_name, application.applicant_email, hashed, now, now)
        .run();
      learner = { id: learnerId };
      isNewAccount = true;
    }

    const existingEnrollment = await c.env.DB.prepare(
      "SELECT id FROM numsal_enrollments WHERE learner_id = ? AND course_id = ?"
    )
      .bind(learner.id, course.id)
      .first();
    if (!existingEnrollment) {
      await c.env.DB.prepare(
        `INSERT INTO numsal_enrollments (id, learner_id, course_id, enrolled_at, completed_lesson_ids, last_activity_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`
      )
        .bind(genId(), learner.id, course.id, now, now, now, now)
        .run();
    }

    await c.env.DB.prepare(
      "UPDATE numsal_applications SET status = 'ACCEPTED', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(user.id, now, now, application.id)
      .run();

    const loginUrl = c.env.NUMSAL_FRONTEND_URL || "https://numsal.ampbenin.org";
    const modalityLabel = MODALITY_LABELS[course.modality] || course.modality;

    try {
      await sendResendEmail(c, {
        to: application.applicant_email,
        subject: `Admission au programme "${course.title}" — NumSAL`,
        text: [
          `Bonjour ${application.applicant_name},`,
          ``,
          `Félicitations, votre candidature au programme "${course.title}" (${modalityLabel}) a été retenue.`,
          course.admissionInstructions ? `\n${course.admissionInstructions}\n` : "",
          isNewAccount
            ? `Un compte a été créé pour vous sur NumSAL :\nEmail : ${application.applicant_email}\nMot de passe temporaire : ${tempPassword}\nVous devrez le changer dès votre première connexion.`
            : `Vous pouvez accéder au programme dès maintenant avec votre compte NumSAL existant.`,
          ``,
          `Connectez-vous ici : ${loginUrl}/login`,
          contactBlockText(course),
        ].filter(Boolean).join("\n"),
        html: [
          `<p>Bonjour ${escapeHtml(application.applicant_name)},</p>`,
          `<p>Félicitations, votre candidature au programme <strong>${escapeHtml(course.title)}</strong> (${escapeHtml(modalityLabel)}) a été retenue.</p>`,
          course.admissionInstructions
            ? `<p>${escapeHtml(course.admissionInstructions).replace(/\n/g, "<br>")}</p>`
            : "",
          isNewAccount
            ? `<p>Un compte a été créé pour vous sur NumSAL :<br>Email : ${escapeHtml(application.applicant_email)}<br>Mot de passe temporaire : <strong>${escapeHtml(tempPassword)}</strong><br>Vous devrez le changer dès votre première connexion.</p>`
            : `<p>Vous pouvez accéder au programme dès maintenant avec votre compte NumSAL existant.</p>`,
          `<p style="text-align:center;margin-top:24px;"><a href="${loginUrl}/login" style="display:inline-block;background:#C9903A;color:#111111;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:700;">Se connecter à NumSAL →</a></p>`,
        ].filter(Boolean).join(""),
      });
    } catch (mailError) {
      console.error("Erreur envoi email d'admission NumSAL:", mailError.message);
    }

    return c.json({ message: "Candidature acceptée, email d'admission envoyé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Formateur/tuteur rattaché/ADMIN : rejeter une candidature -------------------- */
courseRouter.patch("/:id/applications/:applicationId/reject", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const courseRow = await getCourseRow(c, c.req.param("id"));
    if (!courseRow) return c.json({ message: "Cours introuvable" }, 404);
    const course = rowToCourse(courseRow);

    if (!canReviewCourse(course, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à évaluer ce programme" }, 403);
    }

    const application = await c.env.DB.prepare(
      "SELECT * FROM numsal_applications WHERE id = ? AND course_id = ?"
    )
      .bind(c.req.param("applicationId"), course.id)
      .first();
    if (!application) return c.json({ message: "Candidature introuvable" }, 404);
    if (application.status !== "PENDING") {
      return c.json({ message: "Cette candidature a déjà été traitée" }, 409);
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE numsal_applications SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(user.id, now, now, application.id)
      .run();

    return c.json({ message: "Candidature rejetée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { courseRouter };
