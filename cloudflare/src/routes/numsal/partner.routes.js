import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/numsal/partnerController.js + routes/numsal/partnerRoutes.js (Express).
// Stockage : Cloudflare D1 (binding "DB"), table "numsal_partners".
// Lecture publique (page /partenaires) + gestion réservée à l'ADMIN.
const partnerRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToPartner(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    logoUrl: row.logo_url,
    websiteUrl: row.website_url,
    order: row.order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// --- Public : GET / (listPartners) ---
partnerRouter.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM numsal_partners ORDER BY "order" ASC, created_at ASC`
    ).all();
    return c.json({ items: results.map(rowToPartner) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// Toutes les routes ci-dessous sont réservées ADMIN.
const adminPartner = new Hono();
adminPartner.use("*", authMiddleware());
adminPartner.use("*", requireRole("ADMIN"));

// --- POST / (createPartner) ---
adminPartner.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    if (!body.name) {
      return c.json({ message: "Le nom du partenaire est requis" }, 400);
    }

    const last = await c.env.DB.prepare(
      `SELECT "order" FROM numsal_partners ORDER BY "order" DESC LIMIT 1`
    ).first();
    const order = last ? last.order + 1 : 0;

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO numsal_partners
       (id, name, description, logo_url, website_url, "order", created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.name, body.description || "", body.logoUrl || "", body.websiteUrl || "", order, now, now)
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM numsal_partners WHERE id = ?").bind(id).first();
    return c.json(rowToPartner(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /reorder (reorderPartners) — déclarée avant "/:id" ---
adminPartner.put("/reorder", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { partnerIds } = body;

    const totalRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM numsal_partners`).first();
    const total = totalRow?.n ?? 0;

    if (!Array.isArray(partnerIds) || partnerIds.length !== total) {
      return c.json({ message: "partnerIds doit contenir exactement tous les partenaires" }, 400);
    }

    const now = new Date().toISOString();
    await Promise.all(
      partnerIds.map((id, index) =>
        c.env.DB.prepare(`UPDATE numsal_partners SET "order" = ?, updated_at = ? WHERE id = ?`)
          .bind(index, now, id)
          .run()
      )
    );

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM numsal_partners ORDER BY "order" ASC`
    ).all();
    return c.json({ items: results.map(rowToPartner) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /upload-logo (uploadLogo) ---
// Upload d'image réel (Cloudinary, multipart + streamifier côté Express) hors
// périmètre de ce portage : nécessiterait de reproduire l'upload signé Cloudinary
// via fetch/WebCrypto (HMAC du payload) et la lecture multipart Hono
// (c.req.parseBody()), non testé ici faute d'accès à CLOUDINARY_* en environnement
// Workers. Endpoint laissé en 501 explicite plutôt qu'à moitié simulé — même
// doctrine que POST /:id/partner-logo dans routes/gestionamp/user.routes.js.
adminPartner.post("/upload-logo", async (c) => {
  return c.json(
    { message: "Upload de logo partenaire non encore porté sur Workers (voir commentaire du code)." },
    501
  );
});

// --- PUT /:id (updatePartner) ---
adminPartner.put("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM numsal_partners WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Partenaire introuvable" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE numsal_partners SET
         name = ?, description = ?, logo_url = ?, website_url = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        body.name ?? existing.name,
        body.description ?? existing.description,
        body.logoUrl ?? existing.logo_url,
        body.websiteUrl ?? existing.website_url,
        now,
        id
      )
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM numsal_partners WHERE id = ?").bind(id).first();
    return c.json(rowToPartner(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /:id (deletePartner) ---
adminPartner.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM numsal_partners WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Partenaire introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM numsal_partners WHERE id = ?").bind(id).run();
    return c.json({ message: "Partenaire supprimé avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

partnerRouter.route("/", adminPartner);

export { partnerRouter };
