import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de routes/numsal/formTemplateRoutes.js + controllers/numsal/formTemplateController.js
// (Express). Bibliotheque de formulaires de candidature reutilisables entre programmes :
// un formateur/admin enregistre le formulaire d'un programme sous un nom, puis n'importe
// quel autre programme peut l'importer (copie des champs, cote frontend). Reserve aux
// comptes FORMATEUR/ADMIN (jamais public). Stockage : Cloudflare D1, table
// "numsal_form_templates" (voir migration 0024).
const formTemplateRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToTemplate(row) {
  if (!row) return null;
  return { ...row, _id: row.id, fields: row.fields ? JSON.parse(row.fields) : [] };
}

formTemplateRouter.use("*", authMiddleware());
formTemplateRouter.use("*", requireRole("FORMATEUR", "ADMIN"));

// --- GET / (listTemplates) ---
formTemplateRouter.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_form_templates ORDER BY created_at DESC"
    ).all();
    return c.json({ items: results.map(rowToTemplate) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST / (createTemplate) ---
formTemplateRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { name, fields } = body;

    if (!name) return c.json({ message: "Le nom du modèle est requis" }, 400);
    if (!Array.isArray(fields) || fields.length === 0) {
      return c.json({ message: "Le modèle doit contenir au moins un champ" }, 400);
    }

    // Les champs "système" (nom/email/téléphone) sont déjà injectés automatiquement
    // dans chaque programme — un modèle ne stocke que les champs propres au formulaire.
    const customFields = fields.filter((f) => !f.locked);
    if (customFields.length === 0) {
      return c.json(
        { message: "Ajoutez au moins un champ personnalisé avant d'enregistrer un modèle" },
        400
      );
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      "INSERT INTO numsal_form_templates (id, name, fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(id, name, JSON.stringify(customFields), now, now)
      .run();

    return c.json(rowToTemplate({ id, name, fields: JSON.stringify(customFields), created_at: now, updated_at: now }), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /:id (deleteTemplate) ---
formTemplateRouter.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const template = await c.env.DB.prepare("SELECT id FROM numsal_form_templates WHERE id = ?")
      .bind(id)
      .first();
    if (!template) return c.json({ message: "Modèle introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM numsal_form_templates WHERE id = ?").bind(id).run();
    return c.json({ message: "Modèle supprimé avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { formTemplateRouter };
