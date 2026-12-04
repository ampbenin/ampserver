import { Hono } from "hono";

// Port du domaine "newsletter" (Express: routes/newsletterRoute.js + controllers/newsletterController.js,
// subscribeNewsletter). Stockage : Cloudflare D1 (binding "DB"), table "newsletters".
const newsletterRouter = new Hono();

// POST /api/newsletter (subscribeNewsletter)
newsletterRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { fullname, email, alert_type } = body;

    if (!fullname || !email) {
      return c.json({ message: "Nom et email sont requis" }, 400);
    }

    const existing = await c.env.DB.prepare("SELECT id FROM newsletters WHERE email = ?")
      .bind(email)
      .first();
    if (existing) {
      return c.json({ message: "Email déjà inscrit" }, 409);
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID().replace(/-/g, "");
    await c.env.DB.prepare(
      "INSERT INTO newsletters (id, fullname, email, alert_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(id, fullname, email, alert_type || "journalier", now, now)
      .run();

    return c.json(
      { message: "Inscription réussie !", data: { id, fullname, email, alert_type: alert_type || "journalier" } },
      201
    );
  } catch (error) {
    console.error("Erreur newsletter :", error);
    return c.json({ message: error.message || "Erreur serveur" }, 500);
  }
});

export { newsletterRouter };
