import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port du module CMS "pages" (Express: controllers/cms/pageController.js,
// models/cms/CmsPage.js, routes/cms/pages.js).
// Document-clé : une ligne par pageKey (home | a-propos | programmes), upsert.
// Stockage : Cloudflare D1 (binding "DB"), table "cms_pages". `zones` est un objet
// libre (forme dépend de pageKey) stocké en JSON stringifié dans la colonne TEXT.
const pageRouter = new Hono();

// --- Public : GET /:pageKey (getPage) ---
pageRouter.get("/:pageKey", async (c) => {
  try {
    const pageKey = c.req.param("pageKey");

    const page = await c.env.DB.prepare("SELECT * FROM cms_pages WHERE page_key = ?")
      .bind(pageKey)
      .first();

    if (!page) {
      return c.json({ message: "Page non trouvée" }, 404);
    }

    return c.json({
      pageKey: page.page_key,
      zones: JSON.parse(page.zones || "{}"),
      status: page.status,
      updatedBy: page.updated_by,
      createdAt: page.created_at,
      updatedAt: page.updated_at,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- Admin : PUT /:pageKey (upsertPage), réservé ADMIN/EDITOR ---
pageRouter.put("/:pageKey", authMiddleware(), requireRole("ADMIN", "EDITOR"), async (c) => {
  try {
    const pageKey = c.req.param("pageKey");
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { zones, status } = body;
    const now = new Date().toISOString();
    const updatedBy = user?.id || user?.sub || null;

    const existing = await c.env.DB.prepare("SELECT * FROM cms_pages WHERE page_key = ?")
      .bind(pageKey)
      .first();

    const zonesValue = zones !== undefined ? JSON.stringify(zones) : existing?.zones || "{}";
    const statusValue = status !== undefined ? status : existing?.status || "DRAFT";

    if (existing) {
      await c.env.DB.prepare(
        "UPDATE cms_pages SET zones = ?, status = ?, updated_by = ?, updated_at = ? WHERE page_key = ?"
      )
        .bind(zonesValue, statusValue, updatedBy, now, pageKey)
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO cms_pages (page_key, zones, status, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(pageKey, zonesValue, statusValue, updatedBy, now, now)
        .run();
    }

    const page = await c.env.DB.prepare("SELECT * FROM cms_pages WHERE page_key = ?")
      .bind(pageKey)
      .first();

    return c.json({
      pageKey: page.page_key,
      zones: JSON.parse(page.zones || "{}"),
      status: page.status,
      updatedBy: page.updated_by,
      createdAt: page.created_at,
      updatedAt: page.updated_at,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { pageRouter };
