import { Hono } from "hono";
import { authMiddleware } from "../../middleware/auth.js";
import { uploadToCloudinary } from "../../lib/cloudinaryUpload.js";

// Port de controllers/volunteerApplicationController.js +
// controllers/volunteerApplicationGroupController.js + routes/volunteerApplicationRoute.js
// (Express/Mongoose) vers Cloudflare D1 (binding "DB"). Tables : volunteer_applications,
// volunteer_application_groups (migration 0032_volunteer_applications.sql).
//
// Hypothèses/simplifications assumées (à ajuster par l'équipe si les schémas réels diffèrent) :
// - volunteer_programs (portée en parallèle, migration 0030, pas encore confirmée) est supposée
//   avoir au minimum : id, title, status ('DRAFT'/'PUBLISHED'/'CLOSED'/'ARCHIVED'), access_mode
//   ('OPEN'/autre), application_form (JSON TEXT { fields: [...] }), editor_ids (JSON TEXT liste
//   d'ids), reviewer_ids (JSON TEXT liste d'ids), reviewer_scopes (JSON TEXT liste
//   { userId, applicationIds }), application_deadline, admission_instructions,
//   contact_whatsapp, contact_email — mêmes conventions snake_case que numsal_courses.
// - volunteer_form_templates (idem, migration 0029) : au moins id, is_spontaneous_default
//   (0/1), fields (JSON TEXT).
// - volunteers (idem, migration 0029) : au moins id, nom, prenom, email, telephone,
//   password, programs (JSON TEXT liste de { programId, statut }).
// - Toute lecture dans ces 3 tables est faite en best-effort (try/catch, log, continue) :
//   aucune requête vers volunteer_programs/volunteer_form_templates/volunteers ne doit faire
//   échouer une route de ce fichier si la table n'existe pas encore au moment du déploiement
//   (portées par d'autres agents en parallèle).
// - Pas de JOIN SQL : programId/volunteerId/reviewedBy/createdBy sont des ids TEXT bruts,
//   résolus par requête séparée quand nécessaire (comme numsal/enrollment.routes.js).
// - canReviewProgram / getReviewerApplicationScope ci-dessous sont le port direct de la
//   même logique côté Express (controllers/volunteerProgramController.js) : ADMIN gère tout
//   sans condition ; EDITOR seulement les programmes où il figure dans editor_ids (accès
//   complet sur CE programme) ; tout autre rôle (reviewer) seulement s'il figure dans
//   reviewer_ids, éventuellement restreint à un sous-ensemble de candidatures via
//   reviewer_scopes.
// - "Hors d'un programme précis" (candidatures spontanées, programId absent/null) reste
//   réservé à ADMIN seul (même règle que côté Express, cf. commentaire du contrôleur
//   d'origine) — jamais un EDITOR, même affecté à des programmes.
//
// OMIS DANS CE PORTAGE :
// - Pas d'email de masse "copier en gros" ici : cette fonctionnalité (listApplicationEmails
//   côté Express) ne fait QUE renvoyer une liste d'adresses au staff pour copie manuelle —
//   aucun envoi groupé n'est déclenché par ce module, donc le correctif "un appel Resend par
//   destinataire" (voir cms/badgeCampaign.routes.js) ne s'applique à aucune route ci-dessous.
//   Les emails envoyés ici (réception / admission) sont systématiquement adressés à UN SEUL
//   destinataire (le candidat), jamais un envoi par lot.
// - Pas de "Mon espace volontaire" (listMyApplications, generateSetPasswordUrl) dans ce
//   portage : nécessiterait volunteerAuthMiddleware + un système de connexion volontaire
//   dédié, hors périmètre de ce livrable (candidatures/staff uniquement). À porter avec le
//   module d'authentification volontaire.
// - Upload de fichier (CV/pièce jointe) : voir le stub 501 explicite ci-dessous, même ton que
//   POST /gestionamp/api/users/:id/partner-logo (gestionamp/user.routes.js).
// - Pas de tâche planifiée dans ce portage : closeExpiredPrograms() (best-effort) est donc
//   appelée au début de chaque route qui lit/liste des programmes, comme côté Express.

const applicationRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function parseJsonSafe(text, fallback) {
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

/* --- Logique de validation de formulaire, portée telle quelle depuis
   utils/applicationFormLogic.js (Express), inline ici faute de livrable "utils"
   autorisé pour cette tâche — identique au portage numsal/course.routes.js. --- */

const CONDITIONAL_TRIGGER_TYPES = ["SELECT", "CHECKBOX"];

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

// Même convention de duplication que program.routes.js#normalizePriorityBuiltinId
// (pas de module "utils" partagé dans ce portage) — garde le choix de l'admin
// (2 champs obligatoires : email + prénom OU nom) appliqué aussi à la
// validation côté candidature, pas seulement à l'affichage du formulaire.
const OPTIONAL_PRIORITY_IDS = ["applicantFirstName", "applicantLastName"];
function normalizePriorityBuiltinId(priorityBuiltinId) {
  return OPTIONAL_PRIORITY_IDS.includes(priorityBuiltinId) ? priorityBuiltinId : "applicantFirstName";
}
function builtinFieldsForPriority(priorityBuiltinId) {
  const priority = normalizePriorityBuiltinId(priorityBuiltinId);
  return DEFAULT_BUILTIN_FIELDS.map((f) => {
    if (f.id === "applicantPhone") return f;
    const locked = f.id === "applicantEmail" || f.id === priority;
    return { ...f, required: locked ? true : false, locked };
  });
}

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

function validateApplicationResponses(fields, responses) {
  const fieldsById = new Map(fields.map((f) => [f.id, f]));

  for (const field of fields) {
    if (!isFieldVisible(field, responses, fieldsById)) continue;

    const value = responses?.[field.id];
    const isEmpty = value === undefined || value === null || value === "";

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
      if (field.type === "PHONE" && !/^[0-9]{10}$/.test(str)) {
        return `"${field.label}" doit contenir exactement 10 chiffres, sans indicatif`;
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

    if (["FILE", "IMAGE", "PDF", "SIGN_DOCUMENT"].includes(field.type) && typeof value !== "string") {
      return `"${field.label}" doit être un fichier valide`;
    }
  }
  return null;
}

/* --- Mapping ligne D1 <-> objet JS --- */

function rowToApplication(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    programId: row.program_id,
    applicantFirstName: row.applicant_first_name,
    applicantLastName: row.applicant_last_name,
    applicantEmail: row.applicant_email,
    applicantPhone: row.applicant_phone,
    responses: parseJsonSafe(row.responses, {}),
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    volunteerId: row.volunteer_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToGroup(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    programId: row.program_id,
    name: row.name,
    applicationIds: parseJsonSafe(row.application_ids, []),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToProgram(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    status: row.status,
    accessMode: row.access_mode,
    applicationForm: parseJsonSafe(row.application_form, { fields: [] }),
    editorIds: parseJsonSafe(row.editor_ids, []),
    reviewerIds: parseJsonSafe(row.reviewer_ids, []),
    reviewerScopes: parseJsonSafe(row.reviewer_scopes, []),
    applicationDeadline: row.application_deadline,
    admissionInstructions: row.admission_instructions,
    contactWhatsapp: row.contact_whatsapp,
    contactEmail: row.contact_email,
  };
}

/* -------------------- Best-effort : accès à volunteer_programs -------------------- */
/* Table portée en parallèle par un autre agent (migration 0030) : toute requête vers
   elle est protégée par try/catch, jamais de JOIN — si la table est absente ou son
   schéma diffère, la fonction appelante reçoit null plutôt qu'une 500. */
async function getProgramRow(c, programId) {
  try {
    return await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?").bind(programId).first();
  } catch (e) {
    console.error("volunteer_programs indisponible:", e.message);
    return null;
  }
}

async function getSpontaneousFormTemplate(c) {
  try {
    return await c.env.DB.prepare(
      "SELECT * FROM volunteer_form_templates WHERE is_spontaneous_default = 1 LIMIT 1"
    ).first();
  } catch (e) {
    console.error("volunteer_form_templates indisponible:", e.message);
    return null;
  }
}

/* Fait passer au statut CLOSED tout programme PUBLISHED dont la date limite de
   candidature est dépassée — port de closeExpiredPrograms() (Express), best-effort
   car volunteer_programs peut ne pas encore exister au moment du déploiement. */
async function closeExpiredPrograms(c) {
  try {
    await c.env.DB.prepare(
      `UPDATE volunteer_programs SET status = 'CLOSED', updated_at = ?
       WHERE status = 'PUBLISHED' AND application_deadline IS NOT NULL AND application_deadline < ?`
    )
      .bind(new Date().toISOString(), new Date().toISOString())
      .run();
  } catch (e) {
    console.error("volunteer_programs indisponible (closeExpiredPrograms):", e.message);
  }
}

/* -------------------- Port de volunteerProgramController.canReviewProgram -------------------- */
function canReviewProgram(program, user) {
  if (user.role === "ADMIN") return true;
  if (user.role === "EDITOR") {
    return (program.editorIds || []).some((id) => String(id) === String(user.id));
  }
  return (program.reviewerIds || []).some((id) => String(id) === String(user.id));
}

/* -------------------- Port de volunteerProgramController.getReviewerApplicationScope -------------------- */
function getReviewerApplicationScope(program, user) {
  if (user.role === "ADMIN" || user.role === "EDITOR") return null;
  const scope = (program.reviewerScopes || []).find((s) => String(s.userId) === String(user.id));
  if (!scope || !scope.applicationIds || scope.applicationIds.length === 0) return null;
  return scope.applicationIds.map((id) => String(id));
}

/* -------------------- Best-effort : trouve-ou-crée le profil Volunteer -------------------- */
/* Table volunteers portée en parallèle (migration 0029) : si indisponible, l'acceptation
   est quand même enregistrée côté volunteer_applications (status/reviewedBy/reviewedAt),
   simplement sans volunteer_id résolu — jamais d'échec de toute la requête pour cette seule
   raison. */
async function findOrCreateVolunteer(c, application) {
  try {
    let volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE email = ?")
      .bind(application.applicantEmail)
      .first();

    const needsActivationLink = !volunteer || !volunteer.password;

    if (!volunteer) {
      const id = genId();
      const now = new Date().toISOString();
      await c.env.DB.prepare(
        `INSERT INTO volunteers (id, nom, prenom, full_name, email, telephone, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          id,
          application.applicantLastName,
          application.applicantFirstName,
          `${application.applicantFirstName} ${application.applicantLastName}`.trim(),
          application.applicantEmail,
          application.applicantPhone || "",
          now,
          now
        )
        .run();
      volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE id = ?").bind(id).first();
    }

    return { volunteer, needsActivationLink };
  } catch (e) {
    console.error("volunteers indisponible (findOrCreateVolunteer):", e.message);
    return { volunteer: null, needsActivationLink: false };
  }
}

/* La table "volunteers" n'a pas de colonne "programs" (voir migration 0026) : l'affectation
   d'un volontaire à un programme vit dans volunteer_mission_assignments (migration 0033),
   la même table que lit déjà /volunteer-tasks/programs/:programId/progress. Sans cette
   création à l'acceptation, un nouveau volontaire n'apparaît dans la liste "Gérer les tâches"
   qu'après avoir lui-même soumis une tâche (création paresseuse côté task.routes.js). */
async function attachProgramToVolunteer(c, volunteer, programId) {
  if (!volunteer || !programId) return;
  try {
    const now = new Date().toISOString();
    const existing = await c.env.DB.prepare(
      "SELECT id FROM volunteer_mission_assignments WHERE program_id = ? AND volunteer_id = ?"
    )
      .bind(programId, volunteer.id)
      .first();
    if (!existing) {
      await c.env.DB.prepare(
        `INSERT INTO volunteer_mission_assignments (id, program_id, volunteer_id, statut, assigned_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(genId(), programId, volunteer.id, "Non disponible", now, now, now)
        .run();
    }
  } catch (e) {
    console.error("volunteer_mission_assignments indisponible (attachProgramToVolunteer):", e.message);
  }
}

/* -------------------- Emails : UN destinataire à la fois (jamais un lot) -------------------- */

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function contactBlockText(program) {
  const lines = [];
  if (program?.contactWhatsapp) lines.push(`WhatsApp : ${program.contactWhatsapp}`);
  if (program?.contactEmail) lines.push(`Email : ${program.contactEmail}`);
  return lines.length ? `\nUne question ? ${lines.join(" — ")}` : "";
}

const RESEND_FROM = "VOLONTAIRE AMP BENIN <candidatures@ampbenin.org>";

/* Appel HTTP direct Resend, pas de SDK npm — même pattern que numsal/course.routes.js
   (sendResendEmail) et conforme au correctif de confidentialité déjà appliqué dans
   cms/badgeCampaign.routes.js : `to` ne contient ici qu'UN SEUL destinataire, jamais
   un tableau de plusieurs adresses (aucune route de ce fichier n'envoie à un lot). */
async function sendResendEmail(c, { to, subject, text, html }) {
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: RESEND_FROM, to, subject, text, html }),
  });
}

async function sendReceivedEmail(c, application, program) {
  const name = `${application.applicantFirstName} ${application.applicantLastName}`;
  const label = program ? `au programme "${program.title}"` : "spontanée";
  try {
    await sendResendEmail(c, {
      to: application.applicantEmail,
      subject: program ? `Candidature reçue — ${program.title}` : "Candidature spontanée reçue — AMP BÉNIN",
      text: [
        `Bonjour ${name},`,
        ``,
        `Nous avons bien reçu votre candidature ${label}.`,
        `Notre équipe va l'examiner et vous serez averti(e) par email si votre profil est retenu.`,
        ``,
        `Merci de votre intérêt pour le volontariat AMP BÉNIN !`,
        contactBlockText(program),
      ].join("\n"),
      html: [
        `<p>Bonjour ${escapeHtml(name)},</p>`,
        `<p>Nous avons bien reçu votre candidature ${program ? `au programme <strong>${escapeHtml(program.title)}</strong>` : "spontanée"}.</p>`,
        `<p>Notre équipe va l'examiner et vous serez averti(e) par email si votre profil est retenu.</p>`,
        `<p>Merci de votre intérêt pour le volontariat AMP BÉNIN !</p>`,
      ].join(""),
    });
  } catch (mailError) {
    console.error("Erreur envoi email de réception de candidature volontaire:", mailError.message);
  }
}

async function sendAcceptedEmail(c, application, program) {
  const name = `${application.applicantFirstName} ${application.applicantLastName}`;
  try {
    await sendResendEmail(c, {
      to: application.applicantEmail,
      subject: program ? `Admission au programme "${program.title}" — AMP BÉNIN` : "Bienvenue chez les volontaires AMP BÉNIN",
      text: [
        `Bonjour ${name},`,
        ``,
        program
          ? `Félicitations, votre candidature au programme "${program.title}" a été retenue.`
          : `Merci pour votre engagement, votre profil rejoint notre fichier de volontaires.`,
        program?.admissionInstructions ? `\n${program.admissionInstructions}\n` : "",
        `Notre équipe pourra vous recontacter pour la suite.`,
        contactBlockText(program),
      ].filter(Boolean).join("\n"),
      html: [
        `<p>Bonjour ${escapeHtml(name)},</p>`,
        `<p>${program
          ? `Félicitations, votre candidature au programme <strong>${escapeHtml(program.title)}</strong> a été retenue.`
          : `Merci pour votre engagement, votre profil rejoint notre fichier de volontaires.`}</p>`,
        program?.admissionInstructions
          ? `<p>${escapeHtml(program.admissionInstructions).replace(/\n/g, "<br>")}</p>`
          : "",
        `<p>Notre équipe pourra vous recontacter pour la suite.</p>`,
      ].filter(Boolean).join(""),
    });
  } catch (mailError) {
    console.error("Erreur envoi email d'admission volontaire:", mailError.message);
  }
}

/* -------------------- Interne : accepter une candidature -------------------- */
async function finalizeAcceptance(c, application, program, reviewerId) {
  const { volunteer } = await findOrCreateVolunteer(c, application);
  if (volunteer && program) {
    await attachProgramToVolunteer(c, volunteer, program.id);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE volunteer_applications SET status = 'ACCEPTED', reviewed_by = ?, reviewed_at = ?, volunteer_id = ?, updated_at = ? WHERE id = ?"
  )
    .bind(reviewerId, now, volunteer?.id || null, now, application.id)
    .run();

  await sendAcceptedEmail(c, application, program);
}

/* -------------------- Autorisation partagée candidature <-> programme -------------------- */
/* Retourne { error: { status, message } } si refusé, sinon { program } (program peut être
   null pour une candidature spontanée, déjà vérifiée ADMIN par l'appelant). */
async function checkApplicationAccess(c, application, user) {
  if (!application.programId) {
    if (user.role !== "ADMIN") return { error: { status: 403, message: "Non autorisé" } };
    return { program: null };
  }

  const programRow = await getProgramRow(c, application.programId);
  if (!programRow) return { error: { status: 404, message: "Programme introuvable" } };
  const program = rowToProgram(programRow);

  if (!canReviewProgram(program, user)) {
    return { error: { status: 403, message: "Vous n'êtes pas autorisé à évaluer ce programme" } };
  }
  const scope = getReviewerApplicationScope(program, user);
  if (scope && !scope.includes(String(application.id))) {
    return { error: { status: 403, message: "Cette candidature ne vous est pas affectée" } };
  }
  return { program };
}

/* ==================== Public ==================== */

// --- GET /volunteer/api/applications/spontaneous-form ---
applicationRouter.get("/spontaneous-form", async (c) => {
  try {
    const template = await getSpontaneousFormTemplate(c);
    const fields = template ? parseJsonSafe(template.fields, []) : [];
    return c.json({
      title: "Candidature spontanée",
      fields: [...DEFAULT_BUILTIN_FIELDS, ...fields],
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /volunteer/api/applications --- Postuler (à un programme, ou spontanément)
applicationRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { programId, applicantFirstName, applicantLastName, applicantEmail, applicantPhone, responses } = body;

    if (!applicantEmail) {
      return c.json({ message: "Email requis" }, 400);
    }

    let program = null;
    let fields = null;

    if (programId) {
      await closeExpiredPrograms(c);
      const programRow = await getProgramRow(c, programId);
      if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
      program = rowToProgram(programRow);
      if (!program || program.status === "DRAFT" || program.status === "ARCHIVED") {
        return c.json({ message: "Programme introuvable" }, 404);
      }
      if (program.status === "CLOSED") {
        return c.json({ message: "Les candidatures pour ce programme sont closes (date limite dépassée)." }, 400);
      }
      // Email toujours requis (voir ci-dessus) + le champ prénom/nom choisi par
      // l'admin pour ce programme (program.routes.js#priorityBuiltinId) — 2
      // champs obligatoires au lieu de 3 (retour utilisateur 2026-12-19),
      // appliqué aussi aux programmes créés avant cette fonctionnalité
      // (normalizePriorityBuiltinId défaut "applicantFirstName").
      const priorityBuiltinId = normalizePriorityBuiltinId(program.applicationForm?.priorityBuiltinId);
      if (priorityBuiltinId === "applicantFirstName" && !applicantFirstName) {
        return c.json({ message: "Prénom requis" }, 400);
      }
      if (priorityBuiltinId === "applicantLastName" && !applicantLastName) {
        return c.json({ message: "Nom requis" }, 400);
      }
      const builtinIds = new Set(DEFAULT_BUILTIN_FIELDS.map((f) => f.id));
      const storedById = new Map((program.applicationForm?.fields || []).map((f) => [f.id, f]));
      fields = [
        // Le champ verrouillé (email + priorité) garde des règles fixes ;
        // l'autre prénom/nom devient un champ normal — sa validation doit
        // donc respecter le libellé/type/obligatoire réellement choisis par
        // l'admin (stockés dans program.applicationForm.fields), pas la
        // définition statique par défaut (bug trouvé 2026-12-23 : admin
        // renomme "Nom" en "Date de naissance" + obligatoire, mais la
        // validation ignorait ce choix et gardait "requis: false").
        ...builtinFieldsForPriority(priorityBuiltinId).map((f) => {
          if (f.locked) return f;
          const stored = storedById.get(f.id);
          return stored ? { ...stored, locked: false } : f;
        }),
        ...(program.applicationForm?.fields || []).filter((f) => !f.locked && !builtinIds.has(f.id)),
      ];
    } else {
      if (!applicantFirstName || !applicantLastName) {
        return c.json({ message: "Prénom et nom requis" }, 400);
      }
      const template = await getSpontaneousFormTemplate(c);
      fields = [...DEFAULT_BUILTIN_FIELDS, ...(template ? parseJsonSafe(template.fields, []) : [])];
    }

    const validationError = validateApplicationResponses(
      fields,
      { ...(responses || {}), applicantFirstName, applicantLastName, applicantEmail, applicantPhone }
    );
    if (validationError) return c.json({ message: validationError }, 400);

    if (program) {
      const existing = await c.env.DB.prepare(
        "SELECT id FROM volunteer_applications WHERE program_id = ? AND applicant_email = ?"
      )
        .bind(program.id, applicantEmail)
        .first();
      if (existing) return c.json({ message: "Vous avez déjà postulé à ce programme" }, 409);
    }

    const id = genId();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO volunteer_applications
       (id, program_id, applicant_first_name, applicant_last_name, applicant_email, applicant_phone,
        responses, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
    )
      .bind(id, program?.id || null, applicantFirstName, applicantLastName, applicantEmail,
        applicantPhone || "", JSON.stringify(responses || {}), now, now)
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
    const application = rowToApplication(row);

    if (program && program.accessMode === "OPEN") {
      // Accès ouvert = pas d'examen par le staff, admission immédiate.
      await finalizeAcceptance(c, application, program, null);
      return c.json({ message: "Inscription confirmée", id }, 201);
    }

    await sendReceivedEmail(c, application, program);
    return c.json({ message: "Candidature envoyée avec succès", id }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /volunteer/api/applications/upload-file --- Upload d'un champ IMAGE/PDF/FILE
// Même mécanique que jobApplication.routes.js#POST /upload-file : upload direct
// vers Cloudinary AVANT la création de la candidature (le candidat répond aux
// questions du formulaire pas-à-pas, voir VolunteerApplicationForm.jsx), sans
// rien persister en D1 — l'URL renvoyée est stockée par le front dans
// `responses[fieldId]` au moment du POST / final (createApplication).
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_ATTACHMENT_MIMETYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
];

applicationRouter.post("/upload-file", async (c) => {
  try {
    const body = await c.req.parseBody().catch(() => ({}));
    const file = body.file;

    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return c.json({ message: "Fichier trop volumineux (10 Mo maximum)" }, 400);
    }
    if (file.type && !ALLOWED_ATTACHMENT_MIMETYPES.includes(file.type)) {
      return c.json({ message: "Format de fichier non supporté (PDF, PNG, JPG ou WebP uniquement)" }, 400);
    }

    let uploaded;
    try {
      uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, {
        folder: "amp-benin/volunteer-applications",
      });
    } catch (uploadError) {
      console.error("❌ upload-file (candidature volontariat, Cloudinary) erreur :", uploadError);
      return c.json({ message: "Échec de l'upload du fichier", error: uploadError.message }, 500);
    }

    return c.json({ url: uploaded.secureUrl }, 201);
  } catch (error) {
    console.error("❌ upload-file (candidature volontariat) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /volunteer/api/applications/:id/attachment --- Upload CV/pièce jointe
// Upload réel (Cloudinary) d'une pièce jointe (CV/document) pour une candidature
// déjà créée. Le champ du formulaire concerné (type FILE, voir
// validateApplicationResponses ci-dessus — valeur = une simple URL string) est
// identifié par "fieldId" (multipart, à côté de "file") : l'URL obtenue est
// fusionnée dans `responses[fieldId]` plutôt que dans une colonne dédiée (pas
// de colonne "attachment_url" dans le schéma, voir migrations/0032_volunteer_applications.sql).
// HYPOTHÈSE : à défaut de "fieldId" fourni, on retombe sur la clé "cv".
applicationRouter.post("/:id/attachment", async (c) => {
  try {
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Candidature introuvable" }, 404);

    const body = await c.req.parseBody().catch(() => null);
    const file = body?.file;
    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (!ALLOWED_ATTACHMENT_MIMETYPES.includes(file.type)) {
      return c.json({ message: "Format de fichier non supporté (PDF, PNG, JPG ou WebP uniquement)" }, 400);
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return c.json({ message: "Fichier trop volumineux (10 Mo maximum)" }, 400);
    }

    const fieldId = typeof body?.fieldId === "string" && body.fieldId.trim() ? body.fieldId.trim() : "cv";

    let uploaded;
    try {
      uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, {
        folder: "amp-benin/volunteer-applications",
      });
    } catch (uploadError) {
      console.error("❌ attachment (candidature, Cloudinary) erreur :", uploadError);
      return c.json({ message: "Échec de l'upload de la pièce jointe", error: uploadError.message }, 500);
    }

    const responses = JSON.parse(row.responses || "{}");
    responses[fieldId] = uploaded.secureUrl;
    const now = new Date().toISOString();

    await c.env.DB.prepare("UPDATE volunteer_applications SET responses = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(responses), now, id)
      .run();

    return c.json({ url: uploaded.secureUrl, fieldId }, 201);
  } catch (error) {
    console.error("❌ attachment (candidature) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* ==================== Staff : filtres partagés ==================== */

function buildApplicationFilterSql({ search, dateFrom, dateTo, fieldFilters }) {
  const clauses = [];
  const params = [];

  if (search?.trim()) {
    const like = `%${search.trim()}%`;
    clauses.push("(applicant_first_name LIKE ? OR applicant_last_name LIKE ? OR applicant_email LIKE ? OR applicant_phone LIKE ?)");
    params.push(like, like, like, like);
  }

  if (dateFrom) {
    clauses.push("created_at >= ?");
    params.push(dateFrom);
  }
  if (dateTo) {
    clauses.push("created_at <= ?");
    params.push(`${dateTo}T23:59:59.999`);
  }

  // fieldFilters : filtrage sur les réponses JSON en mémoire (après lecture), pas de
  // wildcard JSON natif fiable en D1 — appliqué séparément après la requête SQL (voir
  // applyFieldFilters ci-dessous), pour rester cohérent avec le reste de ce portage.
  let parsedFieldFilters = null;
  if (fieldFilters) {
    parsedFieldFilters = JSON.parse(fieldFilters); // laisse throw si invalide, comme côté Express
  }

  return { where: clauses.length ? `AND ${clauses.join(" AND ")}` : "", params, parsedFieldFilters };
}

function applyFieldFilters(items, parsedFieldFilters) {
  if (!parsedFieldFilters) return items;
  const entries = Object.entries(parsedFieldFilters || {}).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length === 0) return items;
  return items.filter((item) => entries.every(([fieldId, value]) => item.responses?.[fieldId] === value));
}

function parsePagination(query, defaultLimit = 10) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { page, limit };
}

/* Construit la clause WHERE scopée (programme/spontané, portée réviseur, groupe, statut) +
   filtres libres — partagée par listApplications et listApplicationEmails (même filtre
   exact, juste une projection différente en sortie), port de buildScopedApplicationsQuery. */
async function buildScopedApplicationsWhere(c, query, user) {
  const { programId, status, search, dateFrom, dateTo, fieldFilters, groupId } = query;
  const clauses = [];
  const params = [];
  let allowedIds = null; // null = pas de restriction par id ; sinon Set<string>

  if (programId === "spontaneous") {
    clauses.push("program_id IS NULL");
    if (user.role !== "ADMIN") return { error: { status: 403, message: "Non autorisé" } };
  } else if (programId) {
    const programRow = await getProgramRow(c, programId);
    if (!programRow) return { error: { status: 404, message: "Programme introuvable" } };
    const program = rowToProgram(programRow);
    if (!canReviewProgram(program, user)) {
      return { error: { status: 403, message: "Vous n'êtes pas autorisé à consulter les candidatures de ce programme" } };
    }
    clauses.push("program_id = ?");
    params.push(programId);
    const scope = getReviewerApplicationScope(program, user);
    if (scope) allowedIds = new Set(scope);
  } else if (user.role !== "ADMIN") {
    return { error: { status: 403, message: "Non autorisé" } };
  }

  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }

  // Filtre par groupe (intersection avec une éventuelle restriction de portée réviseur,
  // jamais en l'écrasant).
  if (groupId) {
    let group = null;
    try {
      group = await c.env.DB.prepare("SELECT * FROM volunteer_application_groups WHERE id = ? AND program_id = ?")
        .bind(groupId, programId)
        .first();
    } catch (e) {
      console.error("volunteer_application_groups indisponible:", e.message);
    }
    if (!group) return { error: { status: 404, message: "Groupe introuvable" } };
    const groupIds = parseJsonSafe(group.application_ids, []).map(String);
    if (allowedIds) {
      allowedIds = new Set(groupIds.filter((id) => allowedIds.has(id)));
    } else {
      allowedIds = new Set(groupIds);
    }
  }

  let parsedFieldFilters;
  let searchParams;
  let searchWhere;
  try {
    const built = buildApplicationFilterSql({ search, dateFrom, dateTo, fieldFilters });
    searchWhere = built.where;
    searchParams = built.params;
    parsedFieldFilters = built.parsedFieldFilters;
  } catch {
    return { error: { status: 400, message: "fieldFilters invalide (JSON attendu)" } };
  }

  return {
    whereSql: `WHERE 1=1 ${clauses.length ? `AND ${clauses.join(" AND ")}` : ""} ${searchWhere}`,
    params: [...params, ...searchParams],
    allowedIds,
    parsedFieldFilters,
  };
}

// --- GET /volunteer/api/applications/mine --- Volontaire connecté ("Mon espace") : ses
// propres candidatures. AJOUTÉ (hors brief initial — explicitement signalé comme non
// porté lors du chantier précédent, cf. commentaire en tête de fichier : nécessitait le
// module volunteer-auth, porté depuis). Port direct de
// controllers/volunteerApplicationController.js#listMyApplications.
applicationRouter.get("/mine", authMiddleware(), async (c) => {
  try {
    const authUser = c.get("user");
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_applications WHERE applicant_email = ? ORDER BY created_at DESC"
    )
      .bind(authUser.email)
      .all();

    const applications = results.map(rowToApplication);

    // Batch des titres (1 requête IN(...) au lieu d'un N+1 par candidature — voir
    // audit D1 2026-12-04) — même pattern que buildScopedApplicationsWhere/listApplications.
    const programIds = [...new Set(applications.map((a) => a.programId).filter(Boolean))];
    let titleById = new Map();
    if (programIds.length > 0) {
      try {
        const placeholders = programIds.map(() => "?").join(",");
        const { results: programRows } = await c.env.DB.prepare(
          `SELECT id, title FROM volunteer_programs WHERE id IN (${placeholders})`
        )
          .bind(...programIds)
          .all();
        titleById = new Map(programRows.map((p) => [p.id, p.title]));
      } catch (e) {
        console.error("⚠️ /mine : titres programmes introuvables :", e.message);
      }
    }

    const items = applications.map((application) => ({
      ...application,
      programTitle: application.programId ? titleById.get(application.programId) || null : null,
    }));

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /volunteer/api/applications --- Staff : lister (paginé)
applicationRouter.get("/", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const query = c.req.query();
    const scoped = await buildScopedApplicationsWhere(c, query, user);
    if (scoped.error) return c.json({ message: scoped.error.message }, scoped.error.status);

    const { page, limit } = parsePagination(query);

    // Portée par ids (reviewer scope et/ou groupe) : lus en mémoire (pas d'index attendu
    // au-delà de quelques centaines de candidatures par programme), puis paginés en JS.
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM volunteer_applications ${scoped.whereSql} ORDER BY created_at DESC`
    )
      .bind(...scoped.params)
      .all();

    let items = results.map(rowToApplication);
    if (scoped.allowedIds) items = items.filter((a) => scoped.allowedIds.has(String(a.id)));
    items = applyFieldFilters(items, scoped.parsedFieldFilters);

    const total = items.length;
    const paged = items.slice((page - 1) * limit, page * limit);

    return c.json({ items: paged, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /volunteer/api/applications/emails --- Staff : emails filtrés, pour copie en masse
// (liste renvoyée au staff pour copie manuelle — aucun envoi groupé déclenché ici)
applicationRouter.get("/emails", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const query = c.req.query();
    const scoped = await buildScopedApplicationsWhere(c, query, user);
    if (scoped.error) return c.json({ message: scoped.error.message }, scoped.error.status);

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM volunteer_applications ${scoped.whereSql} ORDER BY created_at DESC LIMIT 2000`
    )
      .bind(...scoped.params)
      .all();

    let items = results.map(rowToApplication);
    if (scoped.allowedIds) items = items.filter((a) => scoped.allowedIds.has(String(a.id)));
    items = applyFieldFilters(items, scoped.parsedFieldFilters);

    const emails = [...new Set(items.map((a) => a.applicantEmail).filter(Boolean))];
    return c.json({ emails, total: emails.length });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /volunteer/api/applications/bulk/accept --- Staff : accepter en masse
applicationRouter.patch("/bulk/accept", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (ids.length === 0) return c.json({ message: "Aucune candidature sélectionnée" }, 400);

    let accepted = 0;
    const failed = [];

    for (const id of ids) {
      try {
        const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
        if (!row) { failed.push({ id, message: "Candidature introuvable" }); continue; }
        const application = rowToApplication(row);
        if (application.status === "ACCEPTED") { failed.push({ id, message: "Déjà acceptée" }); continue; }
        if (application.status === "REJECTED" && user.role !== "ADMIN") {
          failed.push({ id, message: "Déjà rejetée — seul un ADMIN peut revenir sur ce rejet" });
          continue;
        }

        const access = await checkApplicationAccess(c, application, user);
        if (access.error) { failed.push({ id, message: access.error.message }); continue; }

        await finalizeAcceptance(c, application, access.program, user.id);
        accepted += 1;
      } catch (itemError) {
        failed.push({ id, message: itemError.message || "Erreur" });
      }
    }

    return c.json({ accepted, failed });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /volunteer/api/applications/bulk/reject --- Staff : rejeter en masse
applicationRouter.patch("/bulk/reject", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (ids.length === 0) return c.json({ message: "Aucune candidature sélectionnée" }, 400);

    let rejected = 0;
    const failed = [];
    const now = new Date().toISOString();

    for (const id of ids) {
      try {
        const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
        if (!row) { failed.push({ id, message: "Candidature introuvable" }); continue; }
        const application = rowToApplication(row);
        if (application.status !== "PENDING") { failed.push({ id, message: "Déjà traitée" }); continue; }

        const access = await checkApplicationAccess(c, application, user);
        if (access.error) { failed.push({ id, message: access.error.message }); continue; }

        await c.env.DB.prepare(
          "UPDATE volunteer_applications SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
        )
          .bind(user.id, now, now, id)
          .run();
        rejected += 1;
      } catch (itemError) {
        failed.push({ id, message: itemError.message || "Erreur" });
      }
    }

    return c.json({ rejected, failed });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /volunteer/api/applications/bulk?programId=... --- Staff : vider un programme
applicationRouter.delete("/bulk", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const { programId } = c.req.query();
    if (!programId) return c.json({ message: "programId requis" }, 400);

    if (programId === "spontaneous") {
      if (user.role !== "ADMIN") return c.json({ message: "Non autorisé" }, 403);
      const { meta } = await c.env.DB.prepare("DELETE FROM volunteer_applications WHERE program_id IS NULL").run();
      return c.json({ deletedCount: meta?.changes || 0 });
    }

    const programRow = await getProgramRow(c, programId);
    if (!programRow) return c.json({ message: "Programme introuvable" }, 404);
    const program = rowToProgram(programRow);
    if (!canReviewProgram(program, user)) {
      return c.json({ message: "Vous n'êtes pas autorisé à gérer les candidatures de ce programme" }, 403);
    }

    const { meta } = await c.env.DB.prepare("DELETE FROM volunteer_applications WHERE program_id = ?")
      .bind(programId)
      .run();
    return c.json({ deletedCount: meta?.changes || 0 });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* ==================== Staff : groupes de candidatures ==================== */

async function assertCanManageGroups(c, programId, user) {
  const programRow = await getProgramRow(c, programId);
  if (!programRow) return { error: { status: 404, message: "Programme introuvable" } };
  const program = rowToProgram(programRow);
  if (!canReviewProgram(program, user)) {
    return { error: { status: 403, message: "Vous n'êtes pas autorisé à gérer les groupes de ce programme" } };
  }
  return { program };
}

// --- GET /volunteer/api/applications/groups?programId=... --- Staff : lister les groupes
applicationRouter.get("/groups", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const { programId } = c.req.query();
    if (!programId) return c.json({ message: "programId requis" }, 400);

    const auth = await assertCanManageGroups(c, programId, user);
    if (auth.error) return c.json({ message: auth.error.message }, auth.error.status);

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_application_groups WHERE program_id = ? ORDER BY created_at DESC"
    )
      .bind(programId)
      .all();

    // Pas de populate() possible en D1 sans JOIN : chaque membre est résolu par requête
    // séparée best-effort (échelle attendue : quelques candidatures par groupe).
    const items = [];
    for (const row of results) {
      const group = rowToGroup(row);
      const members = [];
      for (const appId of group.applicationIds) {
        const appRow = await c.env.DB.prepare(
          "SELECT id, applicant_first_name, applicant_last_name, applicant_email, status, volunteer_id FROM volunteer_applications WHERE id = ?"
        )
          .bind(appId)
          .first();
        if (appRow) members.push(rowToApplication(appRow));
      }
      items.push({ ...group, applicationIds: members });
    }

    return c.json({ items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /volunteer/api/applications/groups --- Staff : créer un groupe
applicationRouter.post("/groups", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { programId, name, applicationIds } = body;

    if (!programId) return c.json({ message: "programId requis" }, 400);
    if (!name?.trim()) return c.json({ message: "Nom du groupe requis" }, 400);
    if (!Array.isArray(applicationIds) || applicationIds.length < 2) {
      return c.json({ message: "Sélectionnez au moins 2 candidatures pour créer un groupe" }, 400);
    }

    const auth = await assertCanManageGroups(c, programId, user);
    if (auth.error) return c.json({ message: auth.error.message }, auth.error.status);

    // Garde-fou : n'accepte que des candidatures appartenant réellement à ce programme.
    const placeholders = applicationIds.map(() => "?").join(",");
    const { results: validRows } = await c.env.DB.prepare(
      `SELECT id FROM volunteer_applications WHERE id IN (${placeholders}) AND program_id = ?`
    )
      .bind(...applicationIds, programId)
      .all();
    if (validRows.length !== applicationIds.length) {
      return c.json({ message: "Une ou plusieurs candidatures n'appartiennent pas à ce programme" }, 400);
    }

    const id = genId();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO volunteer_application_groups (id, program_id, name, application_ids, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, programId, name.trim(), JSON.stringify(applicationIds), user.id, now, now)
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM volunteer_application_groups WHERE id = ?").bind(id).first();
    return c.json({ message: "Groupe créé", group: rowToGroup(row) }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /volunteer/api/applications/groups/:groupId/members --- Staff : ajouter/retirer
applicationRouter.patch("/groups/:groupId/members", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const { groupId } = c.req.param();
    const body = await c.req.json().catch(() => ({}));
    const { applicationIds, action } = body;

    if (!Array.isArray(applicationIds) || applicationIds.length === 0) {
      return c.json({ message: "Aucune candidature sélectionnée" }, 400);
    }
    if (!["add", "remove"].includes(action)) {
      return c.json({ message: "action invalide (add|remove attendu)" }, 400);
    }

    const groupRow = await c.env.DB.prepare("SELECT * FROM volunteer_application_groups WHERE id = ?")
      .bind(groupId)
      .first();
    if (!groupRow) return c.json({ message: "Groupe introuvable" }, 404);
    const group = rowToGroup(groupRow);

    const auth = await assertCanManageGroups(c, group.programId, user);
    if (auth.error) return c.json({ message: auth.error.message }, auth.error.status);

    let current = new Set(group.applicationIds.map(String));

    if (action === "add") {
      const placeholders = applicationIds.map(() => "?").join(",");
      const { results: validRows } = await c.env.DB.prepare(
        `SELECT id FROM volunteer_applications WHERE id IN (${placeholders}) AND program_id = ?`
      )
        .bind(...applicationIds, group.programId)
        .all();
      if (validRows.length !== applicationIds.length) {
        return c.json({ message: "Une ou plusieurs candidatures n'appartiennent pas à ce programme" }, 400);
      }
      applicationIds.forEach((id) => current.add(String(id)));
    } else {
      const toRemove = new Set(applicationIds.map(String));
      current = new Set([...current].filter((id) => !toRemove.has(id)));
    }

    await c.env.DB.prepare("UPDATE volunteer_application_groups SET application_ids = ?, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify([...current]), new Date().toISOString(), groupId)
      .run();

    return c.json({ message: "Groupe mis à jour" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /volunteer/api/applications/groups/:groupId --- Staff : renommer
applicationRouter.patch("/groups/:groupId", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const { groupId } = c.req.param();
    const body = await c.req.json().catch(() => ({}));
    const { name } = body;
    if (!name?.trim()) return c.json({ message: "Nom du groupe requis" }, 400);

    const groupRow = await c.env.DB.prepare("SELECT * FROM volunteer_application_groups WHERE id = ?")
      .bind(groupId)
      .first();
    if (!groupRow) return c.json({ message: "Groupe introuvable" }, 404);
    const group = rowToGroup(groupRow);

    const auth = await assertCanManageGroups(c, group.programId, user);
    if (auth.error) return c.json({ message: auth.error.message }, auth.error.status);

    await c.env.DB.prepare("UPDATE volunteer_application_groups SET name = ?, updated_at = ? WHERE id = ?")
      .bind(name.trim(), new Date().toISOString(), groupId)
      .run();

    return c.json({ message: "Groupe renommé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /volunteer/api/applications/groups/:groupId --- Staff : supprimer (le tag seul)
applicationRouter.delete("/groups/:groupId", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const { groupId } = c.req.param();

    const groupRow = await c.env.DB.prepare("SELECT * FROM volunteer_application_groups WHERE id = ?")
      .bind(groupId)
      .first();
    if (!groupRow) return c.json({ message: "Groupe introuvable" }, 404);
    const group = rowToGroup(groupRow);

    const auth = await assertCanManageGroups(c, group.programId, user);
    if (auth.error) return c.json({ message: auth.error.message }, auth.error.status);

    await c.env.DB.prepare("DELETE FROM volunteer_application_groups WHERE id = ?").bind(groupId).run();
    return c.json({ message: "Groupe supprimé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* ==================== Staff : candidature unitaire (routes /:id APRÈS /bulk et /groups) ==================== */

// --- PATCH /volunteer/api/applications/:id/accept ---
applicationRouter.patch("/:id/accept", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Candidature introuvable" }, 404);
    const application = rowToApplication(row);

    if (application.status === "ACCEPTED") {
      return c.json({ message: "Cette candidature a déjà été acceptée" }, 409);
    }
    if (application.status === "REJECTED" && user.role !== "ADMIN") {
      return c.json({ message: "Cette candidature a déjà été rejetée — seul un ADMIN peut revenir sur ce rejet" }, 409);
    }

    const access = await checkApplicationAccess(c, application, user);
    if (access.error) return c.json({ message: access.error.message }, access.error.status);

    await finalizeAcceptance(c, application, access.program, user.id);
    return c.json({ message: "Candidature acceptée, email envoyé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /volunteer/api/applications/:id/reject ---
applicationRouter.patch("/:id/reject", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Candidature introuvable" }, 404);
    const application = rowToApplication(row);

    if (application.status !== "PENDING") {
      return c.json({ message: "Cette candidature a déjà été traitée" }, 409);
    }

    const access = await checkApplicationAccess(c, application, user);
    if (access.error) return c.json({ message: access.error.message }, access.error.status);

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE volunteer_applications SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(user.id, now, now, id)
      .run();

    return c.json({ message: "Candidature rejetée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /volunteer/api/applications/:id ---
applicationRouter.delete("/:id", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM volunteer_applications WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Candidature introuvable" }, 404);
    const application = rowToApplication(row);

    if (application.programId) {
      const programRow = await getProgramRow(c, application.programId);
      if (programRow) {
        const program = rowToProgram(programRow);
        if (!canReviewProgram(program, user)) {
          return c.json({ message: "Vous n'êtes pas autorisé à gérer les candidatures de ce programme" }, 403);
        }
        const scope = getReviewerApplicationScope(program, user);
        if (scope && !scope.includes(String(application.id))) {
          return c.json({ message: "Cette candidature ne vous est pas affectée" }, 403);
        }
      }
    } else if (user.role !== "ADMIN") {
      return c.json({ message: "Non autorisé" }, 403);
    }

    await c.env.DB.prepare("DELETE FROM volunteer_applications WHERE id = ?").bind(id).run();
    return c.json({ message: "Candidature supprimée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { applicationRouter };
