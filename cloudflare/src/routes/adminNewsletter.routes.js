import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine admin "newsletters" (Express: routes/admin/newsletter.js +
// controllers/admin/newsletterController.js). Distinct de newsletter.routes.js
// (inscription publique) : ce fichier ne couvre que l'espace ADMIN (getAll,
// sendMail, remove), absent du Worker avant ce chantier. Stockage : Cloudflare D1
// (binding "DB"), table "newsletters" (déjà créée par 0001_init.sql, aucune
// migration supplémentaire nécessaire — voir 0035_misc_site_personnel_jobs_partners.sql).
const adminNewsletterRouter = new Hono();

adminNewsletterRouter.use("*", authMiddleware());
adminNewsletterRouter.use("*", requireRole("ADMIN"));

// --- GET / (getAll) ---
adminNewsletterRouter.get("/", async (c) => {
  try {
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 25);
    const offset = (page - 1) * limit;

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM newsletters ORDER BY created_at DESC LIMIT ? OFFSET ?"
    )
      .bind(limit, offset)
      .all();
    const { total } = await c.env.DB.prepare("SELECT COUNT(*) as total FROM newsletters").first();

    return c.json({ items: results.map((row) => ({ ...row, _id: row.id })), total, page, limit });
  } catch (err) {
    console.error("❌ ERREUR GET NEWSLETTER :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

// --- POST /send (sendMail) ---
// Même logique de sélection des destinataires que côté Express (all/single/list/range),
// envoi par lot de 50 (limite Resend) via fetch direct à l'API Resend — même choix que
// gestionamp/user.routes.js#sendResendEmail, plutôt que la lib npm "resend" utilisée
// côté Express (non ajoutée aux dépendances du Worker).
adminNewsletterRouter.post("/send", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { type, email, from, to, emails, subject, text, html } = body;
    let recipients = [];

    if (type === "all") {
      const { results } = await c.env.DB.prepare("SELECT email FROM newsletters").all();
      recipients = results.map((r) => r.email);
    } else if (type === "single" && email) {
      recipients = [email];
    } else if (type === "list" && Array.isArray(emails)) {
      recipients = emails.filter(Boolean);
    } else if (type === "range") {
      const { results } = await c.env.DB.prepare("SELECT email FROM newsletters ORDER BY created_at DESC").all();
      const f = Math.max(0, parseInt(from) || 0);
      const t = Math.min(results.length - 1, parseInt(to) || results.length - 1);
      recipients = results.slice(f, t + 1).map((r) => r.email);
    } else {
      return c.json({ error: "Paramètres invalides" }, 400);
    }

    if (!recipients.length) {
      return c.json({ error: "Aucun destinataire" }, 400);
    }

    const batchSize = 50;
    for (let i = 0; i < recipients.length; i += batchSize) {
      const batch = recipients.slice(i, i + batchSize);
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "AMP BENIN <candidatures@ampbenin.org>",
          to: batch,
          subject: subject || "Newsletter",
          text: text || "",
          html: html || undefined,
        }),
      });
      if (!res.ok) {
        console.error("Erreur batch Resend :", await res.text().catch(() => ""));
      }
    }

    return c.json({ ok: true, sentTo: recipients.length });
  } catch (err) {
    console.error("Erreur sendMail:", err);
    return c.json({ error: "Erreur envoi email" }, 500);
  }
});

// --- DELETE /:id (remove) ---
adminNewsletterRouter.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT id FROM newsletters WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ error: "Abonné non trouvé" }, 404);

    await c.env.DB.prepare("DELETE FROM newsletters WHERE id = ?").bind(id).run();
    return c.json({ ok: true });
  } catch (err) {
    console.error("Erreur suppression Newsletter:", err);
    return c.json({ error: "Erreur suppression" }, 500);
  }
});

export { adminNewsletterRouter };
