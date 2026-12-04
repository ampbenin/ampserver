import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/numsal/testimonialController.js + routes/numsal/testimonialRoutes.js (Express).
// Stockage : Cloudflare D1 (binding "DB"), table "numsal_testimonials".
// Soumission publique ("Donner votre avis") + modération réservée à l'ADMIN.
// `contact` n'est jamais renvoyé par les routes publiques (cf. select Express).
//
// Note : authLimiter (rate limiting par compte/IP côté Express, routes/numsal/
// testimonialRoutes.js) n'est pas reproduit ici — aucun middleware de rate
// limiting générique équivalent n'existe encore côté Workers (voir
// cloudflare/src/middleware/auth.js, qui ne fournit qu'auth + rôle). À ajouter
// dans un portage ultérieur dédié au rate limiting.
const testimonialRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToTestimonial(row, { includeContact = false } = {}) {
  if (!row) return null;
  const base = {
    id: row.id,
    fullName: row.full_name,
    photoUrl: row.photo_url,
    message: row.message,
    status: row.status,
    order: row.order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (includeContact) base.contact = row.contact;
  return base;
}

// --- Public : GET / (listPublishedTestimonials) ---
testimonialRouter.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM numsal_testimonials WHERE status = 'PUBLISHED' ORDER BY "order" ASC, created_at ASC`
    ).all();
    return c.json({ items: results.map((r) => rowToTestimonial(r)) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Public : POST / (submitTestimonial) ---
testimonialRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { fullName, contact, photoUrl, message } = body;

    if (!fullName || !contact || !message) {
      return c.json({ message: "Nom complet, contact et avis sont requis" }, 400);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO numsal_testimonials
       (id, full_name, contact, photo_url, message, status, "order", created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)`
    )
      .bind(id, fullName, contact, photoUrl || "", message, now, now)
      .run();

    return c.json({ message: "Merci ! Votre avis a été envoyé et sera publié après validation." }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Public : POST /upload-photo (uploadPhoto) ---
// Upload d'image réel (Cloudinary, multipart + streamifier côté Express) hors
// périmètre de ce portage : nécessiterait de reproduire l'upload signé Cloudinary
// via fetch/WebCrypto (HMAC du payload) et la lecture multipart Hono
// (c.req.parseBody()), non testé ici faute d'accès à CLOUDINARY_* en environnement
// Workers. Endpoint laissé en 501 explicite plutôt qu'à moitié simulé — même
// doctrine que POST /:id/partner-logo dans routes/gestionamp/user.routes.js.
testimonialRouter.post("/upload-photo", async (c) => {
  return c.json(
    { message: "Upload de photo de témoignage non encore porté sur Workers (voir commentaire du code)." },
    501
  );
});

// Toutes les routes ci-dessous sont réservées ADMIN (modération).
const adminTestimonial = new Hono();
adminTestimonial.use("*", authMiddleware());
adminTestimonial.use("*", requireRole("ADMIN"));

// --- GET /admin/all (listAllTestimonials) — déclarée avant "/:id" ---
adminTestimonial.get("/all", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM numsal_testimonials ORDER BY created_at DESC`
    ).all();
    return c.json({ items: results.map((r) => rowToTestimonial(r, { includeContact: true })) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /reorder (reorderTestimonials) — déclarée avant "/:id" ---
adminTestimonial.put("/reorder", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { testimonialIds } = body;

    const totalRow = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM numsal_testimonials WHERE status = 'PUBLISHED'`
    ).first();
    const total = totalRow?.n ?? 0;

    if (!Array.isArray(testimonialIds) || testimonialIds.length !== total) {
      return c.json({ message: "testimonialIds doit contenir exactement tous les avis publiés" }, 400);
    }

    const now = new Date().toISOString();
    await Promise.all(
      testimonialIds.map((id, index) =>
        c.env.DB.prepare(
          `UPDATE numsal_testimonials SET "order" = ?, updated_at = ? WHERE id = ? AND status = 'PUBLISHED'`
        )
          .bind(index, now, id)
          .run()
      )
    );

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM numsal_testimonials WHERE status = 'PUBLISHED' ORDER BY "order" ASC`
    ).all();
    return c.json({ items: results.map((r) => rowToTestimonial(r, { includeContact: true })) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /:id/publish (publishTestimonial) ---
adminTestimonial.patch("/:id/publish", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM numsal_testimonials WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Avis introuvable" }, 404);

    let order = existing.order;
    if (existing.status !== "PUBLISHED") {
      const last = await c.env.DB.prepare(
        `SELECT "order" FROM numsal_testimonials WHERE status = 'PUBLISHED' ORDER BY "order" DESC LIMIT 1`
      ).first();
      order = last ? last.order + 1 : 0;
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE numsal_testimonials SET status = 'PUBLISHED', "order" = ?, updated_at = ? WHERE id = ?`
    )
      .bind(order, now, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM numsal_testimonials WHERE id = ?").bind(id).first();
    return c.json(rowToTestimonial(updated, { includeContact: true }));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /:id/reject (rejectTestimonial) ---
adminTestimonial.patch("/:id/reject", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM numsal_testimonials WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Avis introuvable" }, 404);

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE numsal_testimonials SET status = 'REJECTED', updated_at = ? WHERE id = ?`
    )
      .bind(now, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM numsal_testimonials WHERE id = ?").bind(id).first();
    return c.json(rowToTestimonial(updated, { includeContact: true }));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /:id (deleteTestimonial) ---
adminTestimonial.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM numsal_testimonials WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Avis introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM numsal_testimonials WHERE id = ?").bind(id).run();
    return c.json({ message: "Avis supprimé avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

testimonialRouter.route("/admin", adminTestimonial);

export { testimonialRouter };
