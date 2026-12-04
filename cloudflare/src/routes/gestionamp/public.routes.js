import { Hono } from "hono";

// Port de routes/gestionamp/publicRoutes.js + controllers/gestionamp/publicController.js
// (Express/Mongoose) vers Hono/D1. Tables : gestionamp_activities (migration 0006),
// gestionamp_finances (migration 0007), gestionamp_reports (migration 0008) — déjà en
// prod, livrées en parallèle par d'autres agents. Routes PUBLIQUES, sans authMiddleware
// (le contrôleur Express les protège par clé API via publicApiMiddleware ;
// l'équivalent Cloudflare, s'il existe, est branché par l'agent qui monte ce routeur
// dans index.js — hors scope ici).

const publicGestionampRouter = new Hono();

// --- GET /stats (Accueil) — getGlobalStats ---
// Statistiques globales : activités VALIDÉES + bilan financier (toutes finances).
publicGestionampRouter.get("/stats", async (c) => {
  try {
    const { total: activitiesValidated } = await c.env.DB.prepare(
      "SELECT COUNT(*) as total FROM gestionamp_activities WHERE status = 'VALIDATED'"
    ).first();

    const { total: totalIncome } = await c.env.DB.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM gestionamp_finances WHERE type = 'INCOME'"
    ).first();

    const { total: totalExpense } = await c.env.DB.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM gestionamp_finances WHERE type = 'EXPENSE'"
    ).first();

    return c.json({
      activitiesValidated,
      totalIncome,
      totalExpense,
      balance: totalIncome - totalExpense,
    });
  } catch (err) {
    console.error("ERREUR getGlobalStats :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

// --- GET /activities (page Actions) — getPublicActivities ---
// Activités VALIDÉES uniquement, champs publics seulement (title/description/createdAt).
publicGestionampRouter.get("/activities", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, description, created_at
       FROM gestionamp_activities
       WHERE status = 'VALIDATED'
       ORDER BY created_at DESC`
    ).all();

    return c.json(results);
  } catch (err) {
    console.error("ERREUR getPublicActivities :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

// --- GET /reports (page Résultats) — getValidatedReports ---
// Rapports VALIDÉS uniquement (year/createdAt).
publicGestionampRouter.get("/reports", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT id, year, created_at
       FROM gestionamp_reports
       WHERE status = 'VALIDATED'
       ORDER BY year DESC`
    ).all();

    return c.json(results);
  } catch (err) {
    console.error("ERREUR getValidatedReports :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

export { publicGestionampRouter };
