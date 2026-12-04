import { Hono } from "hono";

// Port de routes/partnerRoute.js + controllers/partnerController.js#savePartner
// (Express) vers Hono/D1. Route publique de soumission d'un partenariat
// (POST /api/partner-form) — distincte de adminPartner.routes.js (lecture/
// traitement staff). Stockage : table "partners" (migration 0035).
const partnerFormRouter = new Hono();

partnerFormRouter.post("/", async (c) => {
  try {
    const { name, email, location, type, amount, message } = await c.req.json().catch(() => ({}));

    if (!name || !email || !location || !type || !message) {
      return c.json({ result: "error", error: "Tous les champs requis doivent être remplis" }, 400);
    }

    const id = crypto.randomUUID().replace(/-/g, "");
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO partners (id, name, email, location, type, amount, message, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
      .bind(id, name, email, location, type, amount || 0, message, now)
      .run();

    return c.json({ result: "success", message: "Partenariat enregistré avec succès" }, 201);
  } catch (error) {
    console.error("Erreur savePartner :", error);
    return c.json({ result: "error", error: "Erreur serveur, veuillez réessayer" }, 500);
  }
});

export { partnerFormRouter };
