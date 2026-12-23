import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/cms/jobPostingsController.js + routes/cms/jobs.js (Express).
// Stockage : Cloudflare D1 (binding "DB"), table "cms_job_postings" (migration 0014).
//
// Remplace makeSimpleCrud/slugCrud.helper.js pour ce modèle : une offre porte des
// droits délégués par personne (staffAccess) qui nécessitent une vérification par
// item, pas seulement au niveau route — voir getJobAccess() ci-dessous, copie du
// contrôleur Express. create/remove/staff-access restent réservés ADMIN aux deux
// niveaux (défense en profondeur, le contrôleur Express fait pareil) ; update/
// adminList/adminGetById ne gardent que "authentifié" au niveau route, la
// vérification fine par offre se fait entièrement dans le handler, exactement
// comme côté Express (voir commentaire de routes/cms/jobs.js).
//
// Affectable à n'importe quel rôle sauf ADMIN (EC/IS/EDITOR/SUPERVISEUR/
// PARTENAIRE), via leur propre tableau de bord — pas seulement /admin/dashboard.

const jobRouter = new Hono();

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

const DEFAULT_APPLICATION_FORM = {
  fields: [], estimatedDuration: "", backgroundColor: "", textColor: "",
  priorityBuiltinId: "applicantFirstName",
};

// Mêmes 3 champs "système" que jobApplication.routes.js#DEFAULT_BUILTIN_FIELDS
// (gardés synchronisés manuellement, même choix de duplication que déjà fait
// dans ce fichier pour getJobAccess). Seul le libellé est éditable depuis
// l'admin (retour utilisateur, 2026-12-18) — id/type restent fixes, forcés
// ici en garde-fou serveur si jamais modifiés côté client.
//
// Verrouillage/obligation : email est TOUJOURS verrouillé (sert à identifier
// le candidat). L'admin choisit en plus LEQUEL de prénom/nom est le 2e champ
// prioritaire/verrouillé (stocké dans applicationForm.priorityBuiltinId,
// "applicantFirstName" par défaut) — seulement 2 champs obligatoires au lieu
// de 3 au total, retour utilisateur 2026-12-19. Le builtin non choisi reste
// présent mais devient un champ normal (non verrouillé, obligatoire au choix
// de l'admin).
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
];
const BUILTIN_TYPE_BY_ID = Object.fromEntries(DEFAULT_BUILTIN_FIELDS.map((f) => [f.id, f.type]));
const OPTIONAL_PRIORITY_IDS = ["applicantFirstName", "applicantLastName"];

function normalizePriorityBuiltinId(priorityBuiltinId) {
  return OPTIONAL_PRIORITY_IDS.includes(priorityBuiltinId) ? priorityBuiltinId : "applicantFirstName";
}

function ensureBuiltinFields(fields) {
  const existingIds = new Set((fields || []).map((f) => f.id));
  const missing = DEFAULT_BUILTIN_FIELDS.filter((f) => !existingIds.has(f.id));
  return missing.length ? [...missing, ...(fields || [])] : fields || [];
}

function sanitizeFields(fields, priorityBuiltinId) {
  if (!Array.isArray(fields)) return fields;
  const priority = normalizePriorityBuiltinId(priorityBuiltinId);
  return fields.map((f) => {
    const type = BUILTIN_TYPE_BY_ID[f.id];
    if (!type) return f;
    const locked = f.id === "applicantEmail" || f.id === priority;
    // Le type n'est forcé QUE pour le champ verrouillé (email + priorité) —
    // sinon l'autre champ prénom/nom, devenu libre, ne pourrait jamais
    // changer de type (bug trouvé 2026-12-23, voir program.routes.js).
    return { ...f, type: locked ? type : f.type, required: locked ? true : f.required, locked };
  });
}

function rowToJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    category: row.category,
    location: row.location,
    applyUrl: row.apply_url,
    applicationLink: row.application_link,
    deadline: row.deadline,
    order: row.order,
    applicationForm: (() => {
      const form = parseJsonSafe(row.application_form, DEFAULT_APPLICATION_FORM);
      const priorityBuiltinId = normalizePriorityBuiltinId(form.priorityBuiltinId);
      return {
        ...form,
        priorityBuiltinId,
        fields: sanitizeFields(ensureBuiltinFields(form.fields), priorityBuiltinId),
      };
    })(),
    status: row.status,
    staffAccess: parseJsonSafe(row.staff_access, []),
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Calcule les droits de `user` sur `job` — ADMIN a toujours tout, sinon on
// cherche son entrée dans staffAccess. canReviewApplications implique
// canViewApplications (étudier permet forcément de voir). Copie exacte de
// controllers/cms/jobPostingsController.js#getJobAccess.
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

const hasAnyAccess = (access) => access.canEditForm || access.canViewApplications || access.canReviewApplications;

// --- GET /cms/api/jobs/admin --- authentifié (filtrage par item ci-dessous)
jobRouter.get("/admin", authMiddleware(), async (c) => {
  try {
    const user = c.get("user");
    const { results } =
      user.role === "ADMIN"
        ? await c.env.DB.prepare('SELECT * FROM cms_job_postings ORDER BY "order" ASC, created_at DESC').all()
        : await c.env.DB.prepare('SELECT * FROM cms_job_postings ORDER BY "order" ASC, created_at DESC').all();

    const items = results
      .map(rowToJob)
      .filter((job) => user.role === "ADMIN" || (job.staffAccess || []).some((a) => String(a.userId) === String(user.id)))
      .map((job) => ({ ...job, myAccess: getJobAccess(job, user) }));

    return c.json({ success: true, items });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /cms/api/jobs/admin/:id --- authentifié (accès vérifié par item)
jobRouter.get("/admin/:id", authMiddleware(), async (c) => {
  try {
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Offre non trouvée" }, 404);

    const job = rowToJob(row);
    const user = c.get("user");
    const access = getJobAccess(job, user);
    if (!hasAnyAccess(access)) {
      return c.json({ message: "Vous n'êtes pas autorisé à accéder à cette offre" }, 403);
    }

    return c.json({ ...job, myAccess: access });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /cms/api/jobs/admin --- ADMIN uniquement
// Volontairement non délégable via staffAccess (décision utilisateur) : ADMIN
// gère le roster d'offres, puis délègue la gestion du contenu via setStaffAccess.
jobRouter.post("/admin", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { title, category, location, applyUrl, applicationLink, deadline, order, applicationForm, status } = body;

    if (!title || !applyUrl) {
      return c.json({ message: "title et applyUrl requis" }, 400);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO cms_job_postings
       (id, title, category, location, apply_url, application_link, deadline, "order", application_form, status, staff_access, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`
    )
      .bind(
        id,
        title,
        category || "",
        location || "",
        applyUrl,
        applicationLink || "",
        deadline || null,
        order || 0,
        JSON.stringify({
          ...DEFAULT_APPLICATION_FORM,
          ...(applicationForm || {}),
          fields: sanitizeFields(applicationForm?.fields, applicationForm?.priorityBuiltinId) || [],
        }),
        status || "DRAFT",
        user.id,
        now,
        now
      )
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(id).first();
    return c.json(rowToJob(row), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /cms/api/jobs/admin/:id --- authentifié (canEditForm vérifié par item)
// staffAccess ne se gère que via setStaffAccess (ADMIN uniquement) — jamais via
// cette route générique, même pour un ADMIN (évite un body partiel qui
// écraserait des affectations existantes par erreur).
jobRouter.put("/admin/:id", authMiddleware(), async (c) => {
  try {
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Offre non trouvée" }, 404);

    const job = rowToJob(row);
    const user = c.get("user");
    const access = getJobAccess(job, user);
    if (!access.canEditForm) {
      return c.json({ message: "Vous n'êtes pas autorisé à modifier cette offre" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const { staffAccess, ...rest } = body; // ignoré volontairement, voir setStaffAccess

    const next = {
      title: rest.title ?? job.title,
      category: rest.category ?? job.category,
      location: rest.location ?? job.location,
      applyUrl: rest.applyUrl ?? job.applyUrl,
      applicationLink: rest.applicationLink ?? job.applicationLink,
      deadline: rest.deadline !== undefined ? rest.deadline : job.deadline,
      order: rest.order ?? job.order,
      applicationForm: rest.applicationForm
        ? {
            ...DEFAULT_APPLICATION_FORM,
            ...job.applicationForm,
            ...rest.applicationForm,
            fields:
              sanitizeFields(
                rest.applicationForm.fields,
                rest.applicationForm.priorityBuiltinId ?? job.applicationForm?.priorityBuiltinId
              ) || job.applicationForm?.fields || [],
          }
        : job.applicationForm,
      status: rest.status ?? job.status,
    };

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE cms_job_postings
       SET title = ?, category = ?, location = ?, apply_url = ?, application_link = ?, deadline = ?, "order" = ?, application_form = ?, status = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        next.title,
        next.category,
        next.location,
        next.applyUrl,
        next.applicationLink,
        next.deadline,
        next.order,
        JSON.stringify(next.applicationForm),
        next.status,
        user.id,
        now,
        id
      )
      .run();

    const updatedRow = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(id).first();
    const updatedJob = rowToJob(updatedRow);
    return c.json({ ...updatedJob, myAccess: getJobAccess(updatedJob, user) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /cms/api/jobs/admin/:id --- ADMIN uniquement
jobRouter.delete("/admin/:id", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Offre non trouvée" }, 404);

    await c.env.DB.prepare("DELETE FROM cms_job_postings WHERE id = ?").bind(id).run();
    return c.json({ success: true, message: "Offre supprimée" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /cms/api/jobs/admin/:id/staff-access --- ADMIN uniquement
// Tout rôle sauf ADMIN est affectable (EC/IS/EDITOR/SUPERVISEUR/PARTENAIRE).
// Retire l'entrée si les 3 droits sont à false plutôt que de laisser une
// entrée vide sans effet.
jobRouter.patch("/admin/:id/staff-access", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const { userId, canEditForm, canViewApplications, canReviewApplications } = body;
    if (!userId) return c.json({ message: "userId requis" }, 400);

    const row = await c.env.DB.prepare("SELECT * FROM cms_job_postings WHERE id = ?").bind(id).first();
    if (!row) return c.json({ message: "Offre non trouvée" }, 404);

    const targetUser = await c.env.DB.prepare("SELECT id, role FROM gestionamp_users WHERE id = ?").bind(userId).first();
    if (!targetUser) return c.json({ message: "Compte introuvable" }, 404);
    if (targetUser.role === "ADMIN") {
      return c.json({ message: "Un compte ADMIN a déjà accès à tout, inutile de l'affecter" }, 400);
    }

    const job = rowToJob(row);
    const hasAny = !!canEditForm || !!canViewApplications || !!canReviewApplications;
    let nextStaffAccess = (job.staffAccess || []).filter((a) => String(a.userId) !== String(userId));
    if (hasAny) {
      nextStaffAccess.push({
        userId,
        canEditForm: !!canEditForm,
        canViewApplications: !!canViewApplications,
        canReviewApplications: !!canReviewApplications,
      });
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare('UPDATE cms_job_postings SET staff_access = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(nextStaffAccess), now, id)
      .run();

    return c.json({ success: true, staffAccess: nextStaffAccess });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /cms/api/jobs/ --- public, ne sert pas les offres dont la date limite
// est dépassée (le CRUD admin, lui, continue de toutes les montrer).
jobRouter.get("/", async (c) => {
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startIso = startOfToday.toISOString();

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM cms_job_postings
       WHERE status = 'PUBLISHED' AND (deadline IS NULL OR deadline >= ?)
       ORDER BY "order" ASC, created_at DESC`
    )
      .bind(startIso)
      .all();

    return c.json({ success: true, items: results.map(rowToJob) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { jobRouter };
