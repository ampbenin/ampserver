import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";
import { uploadToCloudinary } from "../../lib/cloudinaryUpload.js";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml"];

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
    _id: row.id,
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
// Port de controllers/numsal/partnerController.js#uploadLogo : upload signé
// direct vers Cloudinary (voir lib/cloudinaryUpload.js). Ne persiste rien en
// D1 — l'URL renvoyée est utilisée par le front dans le body JSON de
// POST //PUT (logoUrl), comme côté Express.
adminPartner.post("/upload-logo", async (c) => {
  try {
    const body = await c.req.parseBody().catch(() => ({}));
    const file = body.file;

    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (file.size > MAX_FILE_SIZE) {
      return c.json({ message: "Fichier trop volumineux (max 10 Mo)" }, 400);
    }
    if (file.type && !ALLOWED_IMAGE_TYPES.includes(file.type)) {
      return c.json({ message: "Type de fichier non autorisé (image attendue)" }, 400);
    }

    let uploaded;
    try {
      uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, { folder: "numsal/partners" });
    } catch (uploadError) {
      console.error(uploadError);
      return c.json({ message: "Échec de l'upload vers Cloudinary", error: uploadError.message }, 500);
    }

    return c.json({ url: uploaded.secureUrl }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur lors de l'envoi de l'image", error: error.message }, 500);
  }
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
