import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/cms/makeSimpleCrud.js (instancié pour "Action") +
// routes/cms/actions.js (Express). Module CMS (distinct de gestionamp).
// Stockage : Cloudflare D1 (binding "DB"), table "cms_actions".
// Pas de slug/détail public : listPublished triée par order/createdAt,
// CRUD admin par id réservé ADMIN+EDITOR.
const actionRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToAction(row) {
  if (!row) return null;
  return {
    ...row,
    _id: row.id,
    translations: row.translations ? JSON.parse(row.translations) : {},
  };
}

// --- Public : GET / (listPublished) ---
actionRouter.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM cms_actions WHERE status = 'PUBLISHED' ORDER BY "order" ASC, created_at DESC`
    ).all();
    return c.json({ success: true, items: results.map(rowToAction) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// Toutes les routes ci-dessous sont ADMIN + EDITOR (requireEditor côté Express).
const adminAction = new Hono();
adminAction.use("*", authMiddleware());
adminAction.use("*", requireRole("ADMIN", "EDITOR"));

// --- GET /admin (adminList) ---
adminAction.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM cms_actions ORDER BY "order" ASC, created_at DESC`
    ).all();
    return c.json({ success: true, items: results.map(rowToAction) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /admin/:id (adminGetById) ---
adminAction.get("/:id", async (c) => {
  try {
    const row = await c.env.DB.prepare("SELECT * FROM cms_actions WHERE id = ?")
      .bind(c.req.param("id"))
      .first();
    if (!row) return c.json({ message: "Action non trouvé" }, 404);
    return c.json(rowToAction(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /admin (create) ---
adminAction.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const user = c.get("user");
    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO cms_actions
       (id, title, description, media, type, theme, year, report_url, "order", status, translations, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        body.title,
        body.description || "",
        body.media || "",
        body.type || "image",
        body.theme || "",
        body.year ?? null,
        body.reportUrl || "",
        body.order ?? 0,
        body.status || "DRAFT",
        JSON.stringify(body.translations || {}),
        user?.id || user?.sub || null,
        now,
        now
      )
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM cms_actions WHERE id = ?").bind(id).first();
    return c.json(rowToAction(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /admin/:id (update) ---
adminAction.put("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM cms_actions WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Action non trouvé" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const user = c.get("user");
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE cms_actions SET
         title = ?, description = ?, media = ?, type = ?, theme = ?, year = ?,
         report_url = ?, "order" = ?, status = ?, translations = ?, updated_by = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        body.title ?? existing.title,
        body.description ?? existing.description,
        body.media ?? existing.media,
        body.type ?? existing.type,
        body.theme ?? existing.theme,
        body.year ?? existing.year,
        body.reportUrl ?? existing.report_url,
        body.order ?? existing.order,
        body.status ?? existing.status,
        JSON.stringify(body.translations ?? (existing.translations ? JSON.parse(existing.translations) : {})),
        user?.id || user?.sub || null,
        now,
        id
      )
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM cms_actions WHERE id = ?").bind(id).first();
    return c.json(rowToAction(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /admin/:id (remove) ---
adminAction.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM cms_actions WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Action non trouvé" }, 404);

    await c.env.DB.prepare("DELETE FROM cms_actions WHERE id = ?").bind(id).run();
    return c.json({ success: true, message: "Action supprimé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

actionRouter.route("/admin", adminAction);

export { actionRouter, adminAction };
