import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine admin "partners" (Express: routes/admin/partners.js +
// controllers/admin/partnerController.js + models/Partner.js). Pas encore de
// version "public" de ce domaine côté Worker (routes/partnerRoute.js +
// controllers/partnerController.js#savePartner, POST /api/partner-form, n'a pas
// été porté : hors périmètre de ce chantier, qui ne couvrait que la version admin —
// à faire dans un portage ultérieur si besoin). Stockage : Cloudflare D1
// (binding "DB"), table "partners" (migration 0035, distincte de "members").
const adminPartnerRouter = new Hono();

adminPartnerRouter.use("*", authMiddleware());
adminPartnerRouter.use("*", requireRole("ADMIN"));

// --- GET / (getAll) ---
adminPartnerRouter.get("/", async (c) => {
  try {
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 25);
    const offset = (page - 1) * limit;

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM partners ORDER BY created_at DESC LIMIT ? OFFSET ?"
    )
      .bind(limit, offset)
      .all();
    const { total } = await c.env.DB.prepare("SELECT COUNT(*) as total FROM partners").first();

    return c.json({ items: results.map((row) => ({ ...row, _id: row.id })), total, page, limit });
  } catch (err) {
    console.error("ERREUR getAll partners :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

// --- PATCH /:id/approve (approve) ---
adminPartnerRouter.patch("/:id/approve", async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const now = new Date().toISOString();

    await c.env.DB.prepare("UPDATE partners SET status = 'approved', handled_by = ?, handled_at = ? WHERE id = ?")
      .bind(user?.id || user?.sub || null, now, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM partners WHERE id = ?").bind(id).first();
    return c.json({ ok: true, partner: updated });
  } catch (err) {
    console.error("ERREUR approve partner :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

// --- DELETE /:id (delete) ---
adminPartnerRouter.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    await c.env.DB.prepare("DELETE FROM partners WHERE id = ?").bind(id).run();
    return c.json({ ok: true });
  } catch (err) {
    console.error("ERREUR delete partner :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

export { adminPartnerRouter };
