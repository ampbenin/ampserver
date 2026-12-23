import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/volunteerProgramController.js + routes/volunteerProgramRoute.js
// + models/VolunteerProgram.js (Express/Mongoose) vers Cloudflare D1 (binding
// "DB"), table "volunteer_programs" (migration 0026). Système ACTUEL de
// programmes de volontariat (remplace l'ancien "Mission", décommissionné).
//
// Pas de certificatController ici : les colonnes certificate_* ne font que
// stocker les champs de template (URL/format/zones/description) tels quels
// (voir note dans la migration) — aucune génération/rendu portée dans ce fichier.
//
// Logique de formulaire de candidature (ensureBuiltinFields/
// validateFormFieldsDefinition) : port de utils/applicationFormLogic.js,
// inline ici faute de livrable "utils" autorisé pour cette tâche — même
// choix déjà fait côté src/routes/numsal/course.routes.js.
//
// reviewerIds/reviewerScopes/editorIds/tasks/applicationForm/certificateZones :
// stockés en JSON TEXT (voir migration), parsés/sérialisés à chaque lecture/
// écriture. Pas de JOIN vers gestionamp_users : IDs bruts partout, comme le
// reste de ce portage.

const programRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function nowIso() {
  return new Date().toISOString();
}

const isValidHexColor = (value) => /^#[0-9a-fA-F]{6}$/.test(value);

// Type de programme choisi par l'admin à la création (retour utilisateur,
// 2026-12-18) : les 3 types partagent exactement le même fonctionnement
// (candidature, acceptation, suivi des tâches, attestations...) — seuls les
// textes affichés au candidat changent selon le type (voir
// VolunteerApplicationForm.jsx côté front). Tout programme créé avant cette
// fonctionnalité est VOLUNTEERING (seul type qui existait, voir migration
// 0047_volunteer_programs_type.sql).
const PROGRAM_TYPES = ["VOLUNTEERING", "RECRUITMENT", "EXPRESSION_OF_INTEREST"];
const isValidProgramType = (value) => PROGRAM_TYPES.includes(value);

/* Champs "système" toujours présents dans le formulaire de candidature —
   Email toujours verrouillé, Téléphone toujours libre. Prénom/Nom : SEUL
   celui choisi par l'admin (applicationForm.priorityBuiltinId, "Quel champ
   prioritaire" dans l'éditeur) est verrouillé/obligatoire en plus de
   l'email — l'autre devient un champ normal. Retour utilisateur 2026-12-19 :
   2 champs obligatoires au lieu de 3, même changement que job.routes.js. Les
   programmes créés avant cette fonctionnalité utilisent la valeur par défaut
   "applicantFirstName" (voir normalizePriorityBuiltinId), donc gardent
   exactement le même comportement affiché qu'avant pour prénom. */
const DEFAULT_BUILTIN_FIELDS = [
  {
    id: "applicantFirstName", label: "Quel est votre prénom ?", type: "TEXT",
    required: true, locked: true, options: [], validation: {}, conditional: { fieldId: "", values: [] },
  },
  {
    id: "applicantLastName", label: "Quel est votre nom ?", type: "TEXT",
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
const BUILTIN_TYPE_BY_ID = Object.fromEntries(DEFAULT_BUILTIN_FIELDS.map((f) => [f.id, f.type]));
const OPTIONAL_PRIORITY_IDS = ["applicantFirstName", "applicantLastName"];

function normalizePriorityBuiltinId(priorityBuiltinId) {
  return OPTIONAL_PRIORITY_IDS.includes(priorityBuiltinId) ? priorityBuiltinId : "applicantFirstName";
}

function getLockedBuiltinFields(priorityBuiltinId) {
  const priority = normalizePriorityBuiltinId(priorityBuiltinId);
  return DEFAULT_BUILTIN_FIELDS.filter((f) => f.id === "applicantEmail" || f.id === priority);
}

// Force le verrouillage/obligation d'email + du champ prioritaire choisi,
// et déverrouille l'autre champ prénom/nom (garde-fou serveur, même
// convention que job.routes.js#sanitizeFields — empêche un payload client
// trafiqué de contourner la règle "2 champs obligatoires max").
function applyBuiltinLockState(fields, priorityBuiltinId) {
  if (!Array.isArray(fields)) return fields;
  const priority = normalizePriorityBuiltinId(priorityBuiltinId);
  return fields.map((f) => {
    const type = BUILTIN_TYPE_BY_ID[f.id];
    if (!type || f.id === "applicantPhone") return f;
    const locked = f.id === "applicantEmail" || f.id === priority;
    // Le type n'est forcé QUE pour le champ verrouillé (email + priorité) —
    // sinon l'autre champ prénom/nom, devenu libre, ne pourrait jamais
    // changer de type (bug trouvé 2026-12-23 : admin renomme "Nom" en "Date
    // de naissance" et choisit le type Date, mais ça revenait toujours à
    // TEXT car le type était forcé pour les 3 builtins sans condition).
    return { ...f, type: locked ? type : f.type, required: locked ? true : f.required, locked };
  });
}

function ensureBuiltinFields(fields, builtinFields) {
  const existingIds = new Set((fields || []).map((f) => f.id));
  const missing = builtinFields.filter((f) => !existingIds.has(f.id));
  return missing.length ? [...missing, ...(fields || [])] : fields || [];
}

const CONDITIONAL_TRIGGER_TYPES = ["SELECT", "CHECKBOX"];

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

function parseJsonColumn(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function rowToProgram(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    programType: row.program_type || "VOLUNTEERING",
    description: row.description,
    coverImageUrl: row.cover_image_url,
    status: row.status,
    location: row.location,
    startDate: row.start_date,
    endDate: row.end_date,
    capacity: row.capacity,
    accessMode: row.access_mode,
    applicationDeadline: row.application_deadline,
    brandColor: row.brand_color,
    contactWhatsapp: row.contact_whatsapp,
    contactEmail: row.contact_email,
    admissionInstructions: row.admission_instructions,
    reviewerIds: parseJsonColumn(row.reviewer_ids, []),
    reviewerScopes: parseJsonColumn(row.reviewer_scopes, []),
    editorIds: parseJsonColumn(row.editor_ids, []),
    createdBy: row.created_by,
    applicationForm: parseJsonColumn(row.application_form, { fields: [], estimatedDuration: "" }),
    tasks: parseJsonColumn(row.tasks, []),
    missionValidationThreshold: row.mission_validation_threshold,
    missionsFinalizedAt: row.missions_finalized_at,
    partnersBarImageUrl: row.partners_bar_image_url,
    certificateTemplateUrl: row.certificate_template_url,
    certificateTemplatePublicId: row.certificate_template_public_id,
    certificateTemplateFormat: row.certificate_template_format,
    certificateZones: parseJsonColumn(row.certificate_zones, []),
    certificateDescription: row.certificate_description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* Fait passer au statut CLOSED tout programme PUBLISHED dont la date limite
   de candidature est dépassée. Pas de cron dans ce portage : appelée en
   début de chaque route qui lit/liste des programmes, même pattern que
   closeExpiredPrograms côté Express. */
async function closeExpiredPrograms(db) {
  await db
    .prepare(
      `UPDATE volunteer_programs SET status = 'CLOSED', updated_at = ?
       WHERE status = 'PUBLISHED' AND application_deadline IS NOT NULL AND application_deadline < ?`
    )
    .bind(nowIso(), nowIso())
    .run();
}

// ADMIN gère tout programme sans condition. Un EDITOR ne gère que les
// programmes où il figure dans editor_ids. Les autres rôles passent par
// reviewer_ids (voir canReviewProgram côté Express).
function canReviewProgram(program, user) {
  if (user.role === "ADMIN") return true;
  if (user.role === "EDITOR") {
    return (program.editorIds || []).some((id) => String(id) === String(user.id));
  }
  return (program.reviewerIds || []).some((id) => String(id) === String(user.id));
}

const requireStaff = [authMiddleware(), requireRole("ADMIN", "EDITOR")];
const requireAdminOnly = [authMiddleware(), requireRole("ADMIN")];

/* -------------------- Public : catalogue des programmes publiés -------------------- */
programRouter.get("/", async (c) => {
  try {
    await closeExpiredPrograms(c.env.DB);
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, program_type, description, cover_image_url, location, start_date, end_date,
              access_mode, application_deadline, created_at, updated_at
       FROM volunteer_programs WHERE status = 'PUBLISHED' ORDER BY created_at DESC`
    ).all();
    return c.json({ items: results.map(rowToProgram) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Public : schéma du formulaire de candidature d'un programme -------------------- */
programRouter.get("/:id/application-form", async (c) => {
  try {
    await closeExpiredPrograms(c.env.DB);
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();

    if (!row || row.status === "DRAFT" || row.status === "ARCHIVED") {
      return c.json({ message: "Programme introuvable" }, 404);
    }
    if (row.status === "CLOSED") {
      return c.json({ message: "Les candidatures pour ce programme sont closes (date limite dépassée)." }, 400);
    }

    const program = rowToProgram(row);
    return c.json({
      title: program.title,
      programType: program.programType,
      description: program.description,
      location: program.location,
      startDate: program.startDate,
      endDate: program.endDate,
      accessMode: program.accessMode,
      admissionInstructions: program.admissionInstructions || "",
      applicationDeadline: program.applicationDeadline,
      brandColor: program.brandColor || "",
      estimatedDuration: program.applicationForm?.estimatedDuration || "",
      fields: applyBuiltinLockState(
        ensureBuiltinFields(program.applicationForm?.fields, DEFAULT_BUILTIN_FIELDS),
        program.applicationForm?.priorityBuiltinId
      ),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff : liste complète (gestion) -------------------- */
/* ADMIN voit tout. EDITOR ne voit que les programmes affectés (editor_ids).
   Tout autre rôle connecté ne voit que les programmes où il figure comme
   réviseur (reviewer_ids) — retour utilisateur, 2026-11-24. */
programRouter.get("/all", authMiddleware(), async (c) => {
  try {
    await closeExpiredPrograms(c.env.DB);
    const user = c.get("user");
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, program_type, status, location, start_date, end_date, access_mode,
              application_deadline, capacity, reviewer_ids, editor_ids, created_at, updated_at
       FROM volunteer_programs ORDER BY created_at DESC`
    ).all();

    const items = results
      .map(rowToProgram)
      .filter((program) => {
        if (user.role === "ADMIN") return true;
        if (user.role === "EDITOR") return (program.editorIds || []).some((id) => String(id) === String(user.id));
        return (program.reviewerIds || []).some((id) => String(id) === String(user.id));
      })
      .map(({ reviewerIds, editorIds, ...rest }) => rest);

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff (ADMIN/EDITOR) : créer un programme -------------------- */
programRouter.post("/", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const {
      title, programType, description, coverImageUrl, status, location, startDate, endDate,
      capacity, accessMode, applicationDeadline, brandColor,
    } = body;

    if (!title) return c.json({ message: "Titre requis" }, 400);
    if (programType !== undefined && !isValidProgramType(programType)) {
      return c.json({ message: "Type de programme invalide" }, 400);
    }
    if (brandColor && !isValidHexColor(brandColor)) {
      return c.json({ message: "Couleur invalide (format attendu : #RRGGBB)" }, 400);
    }

    const id = genId();
    const now = nowIso();
    const editorIds = user.role === "EDITOR" ? [user.id] : [];

    await c.env.DB.prepare(
      `INSERT INTO volunteer_programs
       (id, title, program_type, description, cover_image_url, status, location, start_date, end_date,
        capacity, access_mode, application_deadline, brand_color, created_by, editor_ids,
        created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        title,
        isValidProgramType(programType) ? programType : "VOLUNTEERING",
        description || "",
        coverImageUrl || "",
        status === "PUBLISHED" ? "PUBLISHED" : "DRAFT",
        location || "",
        startDate || null,
        endDate || null,
        capacity || null,
        accessMode === "OPEN" ? "OPEN" : "APPLICATION",
        applicationDeadline || null,
        brandColor || "",
        user.id,
        JSON.stringify(editorIds),
        now,
        now
      )
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?").bind(id).first();
    return c.json(rowToProgram(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur lors de la création du programme", error: error.message }, 400);
  }
});

/* -------------------- Staff (ADMIN/EDITOR) : détail complet d'un programme -------------------- */
/* Ouvert à n'importe quel rôle connecté (authMiddleware seul) — filtrage fin
   fait par canReviewProgram, même pattern que listAllPrograms. */
programRouter.get("/:id", authMiddleware(), async (c) => {
  try {
    await closeExpiredPrograms(c.env.DB);
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    const priorityBuiltinId = normalizePriorityBuiltinId(program.applicationForm?.priorityBuiltinId);
    program.applicationForm = {
      ...program.applicationForm,
      priorityBuiltinId,
      fields: applyBuiltinLockState(
        ensureBuiltinFields(program.applicationForm?.fields, DEFAULT_BUILTIN_FIELDS),
        priorityBuiltinId
      ),
    };

    return c.json(program);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- Staff (ADMIN/EDITOR) : modifier un programme -------------------- */
programRouter.put("/:id", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const {
      title, programType, description, coverImageUrl, status, location, startDate, endDate,
      capacity, accessMode, applicationDeadline, brandColor,
      admissionInstructions, contactWhatsapp, contactEmail,
      applicationFormFields, estimatedDuration, reviewerIds,
      programTasks, missionValidationThreshold, priorityBuiltinId,
    } = body;

    if (brandColor !== undefined && brandColor && !isValidHexColor(brandColor)) {
      return c.json({ message: "Couleur invalide (format attendu : #RRGGBB)" }, 400);
    }
    if (programType !== undefined && !isValidProgramType(programType)) {
      return c.json({ message: "Type de programme invalide" }, 400);
    }
    if (priorityBuiltinId !== undefined && !OPTIONAL_PRIORITY_IDS.includes(priorityBuiltinId)) {
      return c.json({ message: "Champ prioritaire invalide" }, 400);
    }

    if (title !== undefined) program.title = title;
    if (programType !== undefined) program.programType = programType;
    if (description !== undefined) program.description = description;
    if (coverImageUrl !== undefined) program.coverImageUrl = coverImageUrl;
    if (status !== undefined) program.status = status;
    if (location !== undefined) program.location = location;
    if (startDate !== undefined) program.startDate = startDate || null;
    if (endDate !== undefined) program.endDate = endDate || null;
    if (capacity !== undefined) program.capacity = capacity || null;
    if (accessMode !== undefined) program.accessMode = accessMode;
    if (applicationDeadline !== undefined) program.applicationDeadline = applicationDeadline || null;
    if (brandColor !== undefined) program.brandColor = brandColor;
    if (admissionInstructions !== undefined) program.admissionInstructions = admissionInstructions;
    if (contactWhatsapp !== undefined) program.contactWhatsapp = contactWhatsapp;
    if (contactEmail !== undefined) program.contactEmail = contactEmail;
    if (Array.isArray(reviewerIds)) program.reviewerIds = reviewerIds;

    if (estimatedDuration !== undefined) {
      program.applicationForm.estimatedDuration = estimatedDuration;
    }
    if (priorityBuiltinId !== undefined) {
      program.applicationForm.priorityBuiltinId = normalizePriorityBuiltinId(priorityBuiltinId);
    }
    const effectivePriorityBuiltinId = normalizePriorityBuiltinId(program.applicationForm.priorityBuiltinId);
    if (Array.isArray(applicationFormFields)) {
      const defError = validateFormFieldsDefinition(
        applicationFormFields,
        getLockedBuiltinFields(effectivePriorityBuiltinId)
      );
      if (defError) return c.json({ message: defError }, 400);
      program.applicationForm.fields = applyBuiltinLockState(applicationFormFields, effectivePriorityBuiltinId);
    } else if (priorityBuiltinId !== undefined && Array.isArray(program.applicationForm.fields)) {
      // Changement du champ prioritaire seul (sans republier la liste des champs) :
      // réapplique quand même le verrouillage pour refléter le nouveau choix.
      program.applicationForm.fields = applyBuiltinLockState(
        program.applicationForm.fields,
        effectivePriorityBuiltinId
      );
    }

    if (Array.isArray(programTasks)) {
      const existingTasksById = new Map((program.tasks || []).map((t) => [t.id, t]));
      for (const task of programTasks) {
        if (!task.id || !task.title) {
          return c.json({ message: "Chaque tâche doit avoir un identifiant et un titre" }, 400);
        }
        if (!["ONCE", "DAILY", "WEEKLY"].includes(task.recurrence)) {
          return c.json({ message: `Récurrence invalide pour la tâche "${task.title}"` }, 400);
        }
        if (task.dueAt && Number.isNaN(new Date(task.dueAt).getTime())) {
          return c.json({ message: `Date limite invalide pour la tâche "${task.title}"` }, 400);
        }
        const proofFields = task.proofForm?.fields;
        if (Array.isArray(proofFields) && proofFields.length > 0) {
          const proofError = validateFormFieldsDefinition(proofFields, []);
          if (proofError) return c.json({ message: `Tâche "${task.title}" : ${proofError}` }, 400);
        }

        const existing = existingTasksById.get(task.id);
        if (existing?.publishedAt) {
          task.publishedAt = existing.publishedAt;
        } else if (task.status === "PUBLISHED" && existing?.status !== "PUBLISHED") {
          task.publishedAt = nowIso();
        } else {
          task.publishedAt = null;
        }
      }

      const finalReportCount = programTasks.filter((t) => t.isFinalReport).length;
      if (finalReportCount > 1) {
        return c.json({ message: "Un seul rapport de fin de mission est autorisé par programme" }, 400);
      }

      program.tasks = programTasks;
    }
    if (missionValidationThreshold !== undefined) {
      const threshold = Number(missionValidationThreshold);
      if (Number.isNaN(threshold) || threshold < 0 || threshold > 100) {
        return c.json({ message: "Le seuil de validation doit être un nombre entre 0 et 100" }, 400);
      }
      program.missionValidationThreshold = threshold;
    }

    await c.env.DB.prepare(
      `UPDATE volunteer_programs SET
         title = ?, program_type = ?, description = ?, cover_image_url = ?, status = ?, location = ?,
         start_date = ?, end_date = ?, capacity = ?, access_mode = ?, application_deadline = ?,
         brand_color = ?, admission_instructions = ?, contact_whatsapp = ?, contact_email = ?,
         reviewer_ids = ?, application_form = ?, tasks = ?, mission_validation_threshold = ?,
         updated_at = ?
       WHERE id = ?`
    )
      .bind(
        program.title,
        program.programType,
        program.description,
        program.coverImageUrl,
        program.status,
        program.location,
        program.startDate,
        program.endDate,
        program.capacity,
        program.accessMode,
        program.applicationDeadline,
        program.brandColor,
        program.admissionInstructions,
        program.contactWhatsapp,
        program.contactEmail,
        JSON.stringify(program.reviewerIds || []),
        JSON.stringify(program.applicationForm || { fields: [], estimatedDuration: "" }),
        JSON.stringify(program.tasks || []),
        program.missionValidationThreshold,
        nowIso(),
        program.id
      )
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?").bind(program.id).first();
    return c.json(rowToProgram(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur lors de la mise à jour du programme", error: error.message }, 400);
  }
});

/* -------------------- Staff (ADMIN/EDITOR) : supprimer un programme -------------------- */
/* Pas de table volunteer_applications portée ici (hors périmètre de cette
   tâche) : on ne peut donc pas vérifier "des candidatures existent déjà"
   comme côté Express tant que cette table n'existe pas en D1. Dès qu'elle
   existera, ajouter ici le même garde-fou (409 si des candidatures liées à
   ce programme existent). */
programRouter.delete("/:id", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    await c.env.DB.prepare("DELETE FROM volunteer_programs WHERE id = ?").bind(program.id).run();
    return c.json({ success: true, message: "Programme supprimé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN/EDITOR : portée de candidatures d'un réviseur -------------------- */
/* Port partiel : la validation "les candidatures fournies appartiennent
   réellement à ce programme" (côté Express, via la table VolunteerApplication)
   n'est pas faite ici, cette table n'existant pas encore en D1 (hors
   périmètre de cette tâche) — les applicationIds fournis sont acceptés tels
   quels. À durcir dès que volunteer_applications sera portée. */
programRouter.patch("/:id/reviewer-scope", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const { userId, applicationIds, mode } = body;
    if (!userId) return c.json({ message: "userId requis" }, 400);
    if (!(program.reviewerIds || []).some((id) => String(id) === String(userId))) {
      return c.json({ message: "Ce compte n'est pas réviseur de ce programme" }, 400);
    }

    let reviewerScopes = program.reviewerScopes || [];
    if (mode === "all") {
      reviewerScopes = reviewerScopes.filter((s) => String(s.userId) !== String(userId));
    } else {
      const requestedIds = Array.isArray(applicationIds) ? applicationIds.map(String) : [];
      const existing = reviewerScopes.find((s) => String(s.userId) === String(userId));
      const nextIds = mode === "replace"
        ? [...new Set(requestedIds)]
        : [...new Set([...(existing?.applicationIds?.map(String) || []), ...requestedIds])];

      if (existing) {
        existing.applicationIds = nextIds;
      } else {
        reviewerScopes = [...reviewerScopes, { userId, applicationIds: nextIds }];
      }
    }

    await c.env.DB.prepare("UPDATE volunteer_programs SET reviewer_scopes = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(reviewerScopes), nowIso(), program.id)
      .run();

    return c.json({ reviewerScopes });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN/EDITOR : affecter un superviseur à ce programme -------------------- */
/* L'affectation elle-même vit sur gestionamp_users.supervised_assignments
   (JSON TEXT, voir migration 0003) — pas sur volunteer_programs. */
programRouter.patch("/:id/supervisors", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { supervisorId, volunteerIds } = body;
    if (!supervisorId || !Array.isArray(volunteerIds)) {
      return c.json({ message: "supervisorId et volunteerIds (tableau) requis" }, 400);
    }

    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    const supervisor = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?")
      .bind(supervisorId)
      .first();
    if (!supervisor) return c.json({ message: "Superviseur introuvable" }, 404);
    if (supervisor.role !== "SUPERVISEUR") {
      return c.json({ message: "Ce compte n'a pas le rôle SUPERVISEUR" }, 400);
    }

    const existingAssignments = parseJsonColumn(supervisor.supervised_assignments, []);
    const others = existingAssignments.filter((a) => String(a.programId) !== String(program.id));
    const supervisedAssignments = volunteerIds.length > 0
      ? [...others, { programId: program.id, volunteerIds }]
      : others;

    await c.env.DB.prepare("UPDATE gestionamp_users SET supervised_assignments = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(supervisedAssignments), nowIso(), supervisorId)
      .run();

    return c.json({ message: "Affectation enregistrée", supervisedAssignments });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN/EDITOR : ajouter/retirer un partenaire de ce programme -------------------- */
/* L'affectation vit sur gestionamp_users.partner_program_ids (JSON TEXT). */
programRouter.patch("/:id/partners", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { partnerId, action } = body;
    if (!partnerId || !["add", "remove"].includes(action)) {
      return c.json({ message: 'partnerId et action ("add"|"remove") requis' }, 400);
    }

    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    const partner = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?")
      .bind(partnerId)
      .first();
    if (!partner) return c.json({ message: "Partenaire introuvable" }, 404);
    if (partner.role !== "PARTENAIRE") {
      return c.json({ message: "Ce compte n'a pas le rôle PARTENAIRE" }, 400);
    }

    const partnerProgramIds = parseJsonColumn(partner.partner_program_ids, []);
    const already = partnerProgramIds.some((id) => String(id) === String(program.id));
    let nextPartnerProgramIds = partnerProgramIds;
    if (action === "add" && !already) {
      nextPartnerProgramIds = [...partnerProgramIds, program.id];
    } else if (action === "remove" && already) {
      nextPartnerProgramIds = partnerProgramIds.filter((id) => String(id) !== String(program.id));
    }

    await c.env.DB.prepare("UPDATE gestionamp_users SET partner_program_ids = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(nextPartnerProgramIds), nowIso(), partnerId)
      .run();

    return c.json({ message: "Accès partenaire mis à jour", partnerProgramIds: nextPartnerProgramIds });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN : affecter/retirer un EDITOR sur ce programme -------------------- */
/* Réservé ADMIN — un EDITOR affecté obtient les mêmes pouvoirs qu'un ADMIN
   sur CE programme (voir canReviewProgram). */
programRouter.patch("/:id/editors", ...requireAdminOnly, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { editorId, action } = body;
    if (!editorId || !["add", "remove"].includes(action)) {
      return c.json({ message: 'editorId et action ("add"|"remove") requis' }, 400);
    }

    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);
    const program = rowToProgram(row);

    const editor = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?")
      .bind(editorId)
      .first();
    if (!editor) return c.json({ message: "Compte introuvable" }, 404);
    if (editor.role !== "EDITOR") {
      return c.json({ message: "Ce compte n'a pas le rôle EDITOR" }, 400);
    }

    const editorIds = program.editorIds || [];
    const already = editorIds.some((id) => String(id) === String(editor.id));
    let nextEditorIds = editorIds;
    if (action === "add" && !already) {
      nextEditorIds = [...editorIds, editor.id];
    } else if (action === "remove" && already) {
      nextEditorIds = editorIds.filter((id) => String(id) !== String(editor.id));
    }

    await c.env.DB.prepare("UPDATE volunteer_programs SET editor_ids = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(nextEditorIds), nowIso(), program.id)
      .run();

    return c.json({ message: "Affectation éditeur mise à jour", editorIds: nextEditorIds });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- ADMIN/EDITOR : bannière "Barre des partenaires" de CE programme -------------------- */
/* Port PARTIEL : côté Express, cette route reçoit un upload multipart et
   l'envoie à Cloudinary (streamifier + cloudinary.uploader.upload_stream).
   Cloudinary n'étant pas câblé dans ce Worker (binding/SDK absent, hors
   périmètre de cette tâche), cette route accepte ici directement une URL
   déjà hébergée ailleurs (body JSON { imageUrl }) plutôt que de refaire
   l'upload — à remplacer par un vrai upload dès qu'un binding Cloudinary (ou
   équivalent R2) existera côté Worker. */
programRouter.patch("/:id/partners-bar", ...requireStaff, async (c) => {
  try {
    const user = c.get("user");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Programme introuvable" }, 404);

    const program = rowToProgram(row);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer ce programme" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    if (!body.imageUrl) return c.json({ message: "Aucune image reçue (imageUrl requis)" }, 400);

    await c.env.DB.prepare("UPDATE volunteer_programs SET partners_bar_image_url = ?, updated_at = ? WHERE id = ?")
      .bind(body.imageUrl, nowIso(), program.id)
      .run();

    return c.json({ message: "Barre des partenaires mise à jour", partnersBarImageUrl: body.imageUrl });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { programRouter };
