import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine "contact" (Express: routes/contactRoute.js + controllers/contactController.js
// pour la partie publique, routes/admin/contact.js + controllers/admin/contactController.js pour l'admin).
// Stockage : Cloudflare D1 (binding "DB"), table "contactforms" — migre depuis MongoDB le 2026-12-04
// (Atlas Data API EOL depuis le 30/09/2025, 1 seul document existant au moment de la migration).
const contactRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

// --- Public : POST /api/contact (submitContactForm) ---
contactRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const now = new Date().toISOString();
    const id = genId();

    await c.env.DB.prepare(
      `INSERT INTO contactforms (id, name, email, location, whatsapp, destination, institution, message, handled, handled_by, handled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)`
    )
      .bind(
        id,
        body.name,
        body.email,
        body.location,
        body.whatsapp || null,
        body.destination,
        body.institution || null,
        body.message,
        now,
        now
      )
      .run();

    return c.json({ success: true, message: "Votre message a été envoyé avec succès !" }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ success: false, message: "Erreur serveur, veuillez réessayer plus tard." }, 500);
  }
});

// --- Admin : routes/admin/contact.js (authMiddleware + roleMiddleware('ADMIN')) ---
const adminContact = new Hono();
adminContact.use("*", authMiddleware());
adminContact.use("*", requireRole("ADMIN"));

adminContact.get("/", async (c) => {
  try {
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 25);
    const offset = (page - 1) * limit;

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM contactforms ORDER BY created_at DESC LIMIT ? OFFSET ?"
    )
      .bind(limit, offset)
      .all();
    const { total } = await c.env.DB.prepare("SELECT COUNT(*) as total FROM contactforms").first();

    return c.json({ items: results.map((row) => ({ ...row, _id: row.id })), total, page, limit });
  } catch (err) {
    console.error("ERREUR getAll contacts :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminContact.patch("/:id/handled", async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");

    await c.env.DB.prepare(
      "UPDATE contactforms SET handled = 1, handled_by = ?, handled_at = ? WHERE id = ?"
    )
      .bind(user?.id || user?.sub || null, new Date().toISOString(), id)
      .run();

    return c.json({ ok: true });
  } catch (err) {
    console.error("ERREUR markHandled contact :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminContact.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    await c.env.DB.prepare("DELETE FROM contactforms WHERE id = ?").bind(id).run();
    return c.json({ ok: true });
  } catch (err) {
    console.error("ERREUR delete contact :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

contactRouter.route("/admin", adminContact);

export { contactRouter, adminContact };
