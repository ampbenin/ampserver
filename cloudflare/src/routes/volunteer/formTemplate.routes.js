import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/volunteerFormTemplateController.js +
// routes/volunteerFormTemplateRoute.js (Express). Bibliothèque de modèles de
// formulaire de candidature réutilisables entre programmes de volontariat
// (mirror de numsal/formTemplate.routes.js). Réservé au staff ADMIN/EDITOR —
// jamais public (voir routes/volunteerFormTemplateRoute.js qui utilise
// middlewares/gestionamp/{authMiddleware,roleMiddleware}, pas les middlewares
// "volunteer" côté Express). Stockage : Cloudflare D1, table
// "volunteer_form_templates" (voir migration 0026).
const volunteerFormTemplateRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToTemplate(row) {
  if (!row) return null;
  return {
    ...row,
    _id: row.id,
    fields: row.fields ? JSON.parse(row.fields) : [],
    isSpontaneousDefault: !!row.is_spontaneous_default,
  };
}

volunteerFormTemplateRouter.use("*", authMiddleware());
volunteerFormTemplateRouter.use("*", requireRole("ADMIN", "EDITOR"));

// --- GET / (listTemplates) ---
volunteerFormTemplateRouter.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM volunteer_form_templates ORDER BY created_at DESC"
    ).all();
    return c.json({ items: results.map(rowToTemplate) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST / (createTemplate) ---
volunteerFormTemplateRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { name, fields, isSpontaneousDefault } = body;

    if (!name) return c.json({ message: "Le nom du modèle est requis" }, 400);
    if (!Array.isArray(fields) || fields.length === 0) {
      return c.json({ message: "Le modèle doit contenir au moins un champ" }, 400);
    }

    // Les champs "système" (prénom/nom/email/téléphone) sont déjà injectés
    // automatiquement dans chaque programme — un modèle ne stocke que les
    // champs personnalisés.
    const customFields = fields.filter((f) => !f.locked);
    if (customFields.length === 0) {
      return c.json(
        { message: "Ajoutez au moins un champ personnalisé avant d'enregistrer un modèle" },
        400
      );
    }

    const id = genId();
    const now = new Date().toISOString();

    if (isSpontaneousDefault) {
      await c.env.DB.prepare(
        "UPDATE volunteer_form_templates SET is_spontaneous_default = 0, updated_at = ? WHERE is_spontaneous_default = 1"
      )
        .bind(now)
        .run();
    }

    await c.env.DB.prepare(
      `INSERT INTO volunteer_form_templates (id, name, fields, is_spontaneous_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(id, name, JSON.stringify(customFields), isSpontaneousDefault ? 1 : 0, now, now)
      .run();

    return c.json(
      rowToTemplate({
        id,
        name,
        fields: JSON.stringify(customFields),
        is_spontaneous_default: isSpontaneousDefault ? 1 : 0,
        created_at: now,
        updated_at: now,
      }),
      201
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /:id/set-spontaneous-default (setSpontaneousDefault) ---
// Un seul modèle à la fois peut être le modèle spontané — activer celui-ci
// désactive automatiquement tout autre.
volunteerFormTemplateRouter.patch("/:id/set-spontaneous-default", async (c) => {
  try {
    const id = c.req.param("id");
    const template = await c.env.DB.prepare("SELECT * FROM volunteer_form_templates WHERE id = ?")
      .bind(id)
      .first();
    if (!template) return c.json({ message: "Modèle introuvable" }, 404);

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE volunteer_form_templates SET is_spontaneous_default = 0, updated_at = ? WHERE is_spontaneous_default = 1"
    )
      .bind(now)
      .run();
    await c.env.DB.prepare(
      "UPDATE volunteer_form_templates SET is_spontaneous_default = 1, updated_at = ? WHERE id = ?"
    )
      .bind(now, id)
      .run();

    return c.json(rowToTemplate({ ...template, is_spontaneous_default: 1, updated_at: now }));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /:id (deleteTemplate) ---
volunteerFormTemplateRouter.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const template = await c.env.DB.prepare("SELECT id FROM volunteer_form_templates WHERE id = ?")
      .bind(id)
      .first();
    if (!template) return c.json({ message: "Modèle introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM volunteer_form_templates WHERE id = ?").bind(id).run();
    return c.json({ message: "Modèle supprimé avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { volunteerFormTemplateRouter };
