import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port du module CMS "campaigns" (Express: controllers/cms/campaignController.js,
// models/cms/Campaign.js, routes/cms/campaigns.js).
// Document-clé : une ligne par slug (ex. campagne "16 jours d'activisme"), upsert.
// Stockage : Cloudflare D1 (binding "DB"), table "cms_campaigns". `sections` et
// `dailyArticles` sont des objets/tableaux riches stockés en JSON stringifié (TEXT).
const campaignRouter = new Hono();

// --- Public : GET /:slug (getCampaign) ---
campaignRouter.get("/:slug", async (c) => {
  try {
    const slug = c.req.param("slug");

    const campaign = await c.env.DB.prepare("SELECT * FROM cms_campaigns WHERE slug = ?")
      .bind(slug)
      .first();

    if (!campaign) {
      return c.json({ message: "Campagne non trouvée" }, 404);
    }

    return c.json({
      slug: campaign.slug,
      sections: JSON.parse(campaign.sections || "{}"),
      dailyArticles: JSON.parse(campaign.daily_articles || "[]"),
      status: campaign.status,
      updatedBy: campaign.updated_by,
      createdAt: campaign.created_at,
      updatedAt: campaign.updated_at,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- Admin : PUT /:slug (upsertCampaign), réservé ADMIN/EDITOR ---
campaignRouter.put("/:slug", authMiddleware(), requireRole("ADMIN", "EDITOR"), async (c) => {
  try {
    const slug = c.req.param("slug");
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { sections, dailyArticles, status } = body;
    const now = new Date().toISOString();
    const updatedBy = user?.id || user?.sub || null;

    const existing = await c.env.DB.prepare("SELECT * FROM cms_campaigns WHERE slug = ?")
      .bind(slug)
      .first();

    const sectionsValue =
      sections !== undefined ? JSON.stringify(sections) : existing?.sections || "{}";
    const dailyArticlesValue =
      dailyArticles !== undefined
        ? JSON.stringify(dailyArticles)
        : existing?.daily_articles || "[]";
    const statusValue = status !== undefined ? status : existing?.status || "DRAFT";

    if (existing) {
      await c.env.DB.prepare(
        `UPDATE cms_campaigns SET sections = ?, daily_articles = ?, status = ?, updated_by = ?, updated_at = ?
         WHERE slug = ?`
      )
        .bind(sectionsValue, dailyArticlesValue, statusValue, updatedBy, now, slug)
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO cms_campaigns (slug, sections, daily_articles, status, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(slug, sectionsValue, dailyArticlesValue, statusValue, updatedBy, now, now)
        .run();
    }

    const campaign = await c.env.DB.prepare("SELECT * FROM cms_campaigns WHERE slug = ?")
      .bind(slug)
      .first();

    return c.json({
      slug: campaign.slug,
      sections: JSON.parse(campaign.sections || "{}"),
      dailyArticles: JSON.parse(campaign.daily_articles || "[]"),
      status: campaign.status,
      updatedBy: campaign.updated_by,
      createdAt: campaign.created_at,
      updatedAt: campaign.updated_at,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { campaignRouter };
