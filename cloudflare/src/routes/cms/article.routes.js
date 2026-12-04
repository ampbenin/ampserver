import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/cms/articleController.js + routes/cms/articles.js (Express).
// Module CMS (distinct de gestionamp). Stockage : Cloudflare D1 (binding "DB"),
// table "cms_articles". Articles à slug, plus riches qu'Action : sous-structures
// JSON (stats, pillars, gallery, testimonials, faq) + publishedAt dédié.
const articleRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToArticle(row) {
  if (!row) return null;
  return {
    ...row,
    _id: row.id,
    tags: row.tags ? JSON.parse(row.tags) : [],
    stats: row.stats ? JSON.parse(row.stats) : [],
    pillars: row.pillars ? JSON.parse(row.pillars) : [],
    gallery: row.gallery ? JSON.parse(row.gallery) : [],
    testimonials: row.testimonials ? JSON.parse(row.testimonials) : [],
    faq: row.faq ? JSON.parse(row.faq) : [],
    translations: row.translations ? JSON.parse(row.translations) : {},
  };
}

// Toutes les routes /admin sont ADMIN + EDITOR (requireEditor côté Express),
// déclarées AVANT "/:slug" pour ne pas être captées par le paramètre générique.
const adminArticle = new Hono();
adminArticle.use("*", authMiddleware());
adminArticle.use("*", requireRole("ADMIN", "EDITOR"));

// --- GET /admin (adminList, paginé) ---
adminArticle.get("/", async (c) => {
  try {
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 25);
    const offset = (page - 1) * limit;

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM cms_articles ORDER BY created_at DESC LIMIT ? OFFSET ?"
    )
      .bind(limit, offset)
      .all();
    const { total } = await c.env.DB.prepare("SELECT COUNT(*) as total FROM cms_articles").first();

    return c.json({ success: true, items: results.map(rowToArticle), total, page, limit });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /admin/:id (adminGetById) ---
adminArticle.get("/:id", async (c) => {
  try {
    const row = await c.env.DB.prepare("SELECT * FROM cms_articles WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Article non trouvé" }, 404);
    return c.json(rowToArticle(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /admin (create) ---
adminArticle.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const user = c.get("user");
    const id = genId();
    const now = new Date().toISOString();
    const status = body.status || "DRAFT";
    const publishedAt = status === "PUBLISHED" ? body.publishedAt || now : body.publishedAt || null;

    const existingSlug = await c.env.DB.prepare("SELECT id FROM cms_articles WHERE slug = ?")
      .bind(body.slug)
      .first();
    if (existingSlug) {
      return c.json({ message: "Ce slug existe déjà" }, 409);
    }

    await c.env.DB.prepare(
      `INSERT INTO cms_articles
       (id, slug, title, excerpt, cover_image, body, tags, external_link, date, stats, pillars,
        gallery, testimonials, faq, status, published_at, translations, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        body.slug,
        body.title,
        body.excerpt || "",
        body.coverImage || "",
        body.body || "",
        JSON.stringify(body.tags || []),
        body.externalLink || "",
        body.date || "",
        JSON.stringify(body.stats || []),
        JSON.stringify(body.pillars || []),
        JSON.stringify(body.gallery || []),
        JSON.stringify(body.testimonials || []),
        JSON.stringify(body.faq || []),
        status,
        publishedAt,
        JSON.stringify(body.translations || {}),
        user?.id || user?.sub || null,
        now,
        now
      )
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM cms_articles WHERE id = ?").bind(id).first();
    return c.json(rowToArticle(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /admin/:id (update) ---
adminArticle.put("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM cms_articles WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Article non trouvé" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const user = c.get("user");
    const now = new Date().toISOString();

    if (body.slug && body.slug !== existing.slug) {
      const taken = await c.env.DB.prepare("SELECT id FROM cms_articles WHERE slug = ? AND id != ?")
        .bind(body.slug, id)
        .first();
      if (taken) return c.json({ message: "Ce slug existe déjà" }, 409);
    }

    const nextStatus = body.status ?? existing.status;
    const becomingPublished = nextStatus === "PUBLISHED" && existing.status !== "PUBLISHED";
    const nextPublishedAt = becomingPublished && !existing.published_at
      ? now
      : (body.publishedAt ?? existing.published_at);

    await c.env.DB.prepare(
      `UPDATE cms_articles SET
         slug = ?, title = ?, excerpt = ?, cover_image = ?, body = ?, tags = ?, external_link = ?,
         date = ?, stats = ?, pillars = ?, gallery = ?, testimonials = ?, faq = ?, status = ?,
         published_at = ?, translations = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        body.slug ?? existing.slug,
        body.title ?? existing.title,
        body.excerpt ?? existing.excerpt,
        body.coverImage ?? existing.cover_image,
        body.body ?? existing.body,
        JSON.stringify(body.tags ?? (existing.tags ? JSON.parse(existing.tags) : [])),
        body.externalLink ?? existing.external_link,
        body.date ?? existing.date,
        JSON.stringify(body.stats ?? (existing.stats ? JSON.parse(existing.stats) : [])),
        JSON.stringify(body.pillars ?? (existing.pillars ? JSON.parse(existing.pillars) : [])),
        JSON.stringify(body.gallery ?? (existing.gallery ? JSON.parse(existing.gallery) : [])),
        JSON.stringify(body.testimonials ?? (existing.testimonials ? JSON.parse(existing.testimonials) : [])),
        JSON.stringify(body.faq ?? (existing.faq ? JSON.parse(existing.faq) : [])),
        nextStatus,
        nextPublishedAt,
        JSON.stringify(body.translations ?? (existing.translations ? JSON.parse(existing.translations) : {})),
        user?.id || user?.sub || null,
        now,
        id
      )
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM cms_articles WHERE id = ?").bind(id).first();
    return c.json(rowToArticle(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /admin/:id (remove) ---
adminArticle.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM cms_articles WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Article non trouvé" }, 404);

    await c.env.DB.prepare("DELETE FROM cms_articles WHERE id = ?").bind(id).run();
    return c.json({ success: true, message: "Article supprimé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

articleRouter.route("/admin", adminArticle);

// --- Public : GET / (listPublished, avec filtre tag + limit) ---
articleRouter.get("/", async (c) => {
  try {
    const limit = Math.min(Number(c.req.query("limit")) || 20, 100);
    const tag = c.req.query("tag");

    let query = "SELECT * FROM cms_articles WHERE status = 'PUBLISHED'";
    const binds = [];
    if (tag) {
      // tags stocké en JSON texte : filtre naïf par présence de la sous-chaîne
      // encodée (équivalent du match Mongoose `tags: tag` sur tableau de strings).
      query += " AND tags LIKE ?";
      binds.push(`%"${tag}"%`);
    }
    query += " ORDER BY published_at DESC, created_at DESC LIMIT ?";
    binds.push(limit);

    const { results } = await c.env.DB.prepare(query).bind(...binds).all();
    return c.json({ success: true, items: results.map(rowToArticle) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- Public : GET /:slug (getPublishedBySlug) ---
articleRouter.get("/:slug", async (c) => {
  try {
    const row = await c.env.DB.prepare(
      "SELECT * FROM cms_articles WHERE slug = ? AND status = 'PUBLISHED'"
    )
      .bind(c.req.param("slug"))
      .first();
    if (!row) return c.json({ message: "Article non trouvé" }, 404);
    return c.json(rowToArticle(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { articleRouter, adminArticle };
