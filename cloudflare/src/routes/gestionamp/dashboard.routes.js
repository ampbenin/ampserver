import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/gestionamp/dashboardController.js + routes/gestionamp/dashboardRoutes.js
// (Express) vers Hono/D1. Pas de nouvelle table : agrégats COUNT(*)/SUM(amount) sur les
// tables déjà portées gestionamp_coordinations, gestionamp_institutions, gestionamp_users,
// gestionamp_activities, gestionamp_finances.
//
// Hypothèses/simplifications assumées :
// - Filtre année (admin, ?year=) : comparaison lexicographique de préfixe sur created_at
//   (ISO string), comme dans report.routes.js::generateReportData (start=YYYY-01-01,
//   end=YYYY-12-31T23:59:59.999Z).
// - gestionamp_coordinations/gestionamp_institutions/gestionamp_activities sont portées en
//   parallèle par d'autres agents : comme dans finance.routes.js/report.routes.js, les
//   requêtes sur ces tables sont protégées par try/catch et dégradent à 0 plutôt que de
//   faire échouer toute la route si une table n'existe pas encore.
// - EC/IS sans coordinationCommunaleId/institutionSpecialiseeId dans le JWT -> 403, comme
//   côté Express.
// - Le nom de la coordination/institution est récupéré par un SELECT name séparé (pas de
//   JOIN, même consigne que finance.routes.js).

const dashboardRouter = new Hono();

const sumByType = (rows) => {
  const totalIncomes = rows
    .filter((f) => f.type === "INCOME")
    .reduce((s, f) => s + f.amount, 0);
  const totalExpenses = rows
    .filter((f) => f.type === "EXPENSE")
    .reduce((s, f) => s + f.amount, 0);
  return { totalIncomes, totalExpenses, balance: totalIncomes - totalExpenses };
};

async function safeCount(c, sql, params) {
  try {
    const row = await c.env.DB.prepare(sql).bind(...params).first();
    return row ? row.count : 0;
  } catch (error) {
    console.error(`Requête indisponible (${sql}):`, error.message);
    return 0;
  }
}

/* -------------------- GET /gestionamp/api/dashboard/stats --- ADMIN -------------------- */
dashboardRouter.get("/stats", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const year = c.req.query("year");

    let dateFilter = "";
    let dateParams = [];
    if (year) {
      dateFilter = " AND created_at >= ? AND created_at <= ?";
      dateParams = [`${year}-01-01`, `${year}-12-31T23:59:59.999Z`];
    }

    const [coordinations, institutions, ec, is, planned, pending, completed] = await Promise.all([
      safeCount(c, "SELECT COUNT(*) as count FROM gestionamp_coordinations", []),
      safeCount(c, "SELECT COUNT(*) as count FROM gestionamp_institutions", []),
      safeCount(c, "SELECT COUNT(*) as count FROM gestionamp_users WHERE role = ?", ["EC"]),
      safeCount(c, "SELECT COUNT(*) as count FROM gestionamp_users WHERE role = ?", ["IS"]),
      safeCount(
        c,
        `SELECT COUNT(*) as count FROM gestionamp_activities WHERE status = ?${dateFilter}`,
        ["DRAFT", ...dateParams]
      ),
      safeCount(
        c,
        `SELECT COUNT(*) as count FROM gestionamp_activities WHERE status = ?${dateFilter}`,
        ["SUBMITTED", ...dateParams]
      ),
      safeCount(
        c,
        `SELECT COUNT(*) as count FROM gestionamp_activities WHERE status = ?${dateFilter}`,
        ["VALIDATED", ...dateParams]
      ),
    ]);

    return c.json({
      coordinations,
      institutions,
      ec,
      is,
      activities: { planned, pending, completed },
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- GET /gestionamp/api/dashboard/ec/stats --- EC -------------------- */
dashboardRouter.get("/ec/stats", authMiddleware(), requireRole("EC"), async (c) => {
  try {
    const user = c.get("user");
    const coordinationCommunaleId = user.coordinationCommunaleId;
    if (!coordinationCommunaleId) {
      return c.json({ message: "Accès refusé : aucune coordination communale associée" }, 403);
    }

    let coordinationName = "";
    try {
      const coordination = await c.env.DB.prepare(
        "SELECT name FROM gestionamp_coordinations WHERE id = ?"
      )
        .bind(coordinationCommunaleId)
        .first();
      coordinationName = coordination ? coordination.name : "";
    } catch (error) {
      console.error("gestionamp_coordinations indisponible:", error.message);
    }

    const [planned, completed] = await Promise.all([
      safeCount(
        c,
        "SELECT COUNT(*) as count FROM gestionamp_activities WHERE coordination_communale_id = ? AND status = ?",
        [coordinationCommunaleId, "DRAFT"]
      ),
      safeCount(
        c,
        "SELECT COUNT(*) as count FROM gestionamp_activities WHERE coordination_communale_id = ? AND status = ?",
        [coordinationCommunaleId, "VALIDATED"]
      ),
    ]);

    let finances = [];
    try {
      const { results } = await c.env.DB.prepare(
        "SELECT type, amount FROM gestionamp_finances WHERE coordination_communale_id = ?"
      )
        .bind(coordinationCommunaleId)
        .all();
      finances = results;
    } catch (error) {
      console.error("gestionamp_finances indisponible:", error.message);
    }

    return c.json({
      coordinationName,
      activities: { planned, completed },
      finance: sumByType(finances),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

/* -------------------- GET /gestionamp/api/dashboard/is/stats --- IS -------------------- */
dashboardRouter.get("/is/stats", authMiddleware(), requireRole("IS"), async (c) => {
  try {
    const user = c.get("user");
    const institutionSpecialiseeId = user.institutionSpecialiseeId;
    if (!institutionSpecialiseeId) {
      return c.json({ message: "Accès refusé : aucune institution spécialisée associée" }, 403);
    }

    let institutionName = "";
    try {
      const institution = await c.env.DB.prepare(
        "SELECT name FROM gestionamp_institutions WHERE id = ?"
      )
        .bind(institutionSpecialiseeId)
        .first();
      institutionName = institution ? institution.name : "";
    } catch (error) {
      console.error("gestionamp_institutions indisponible:", error.message);
    }

    const [planned, completed] = await Promise.all([
      safeCount(
        c,
        "SELECT COUNT(*) as count FROM gestionamp_activities WHERE institution_specialisee_id = ? AND status = ?",
        [institutionSpecialiseeId, "DRAFT"]
      ),
      safeCount(
        c,
        "SELECT COUNT(*) as count FROM gestionamp_activities WHERE institution_specialisee_id = ? AND status = ?",
        [institutionSpecialiseeId, "VALIDATED"]
      ),
    ]);

    let finances = [];
    try {
      const { results } = await c.env.DB.prepare(
        "SELECT type, amount FROM gestionamp_finances WHERE institution_specialisee_id = ?"
      )
        .bind(institutionSpecialiseeId)
        .all();
      finances = results;
    } catch (error) {
      console.error("gestionamp_finances indisponible:", error.message);
    }

    return c.json({
      institutionName,
      activities: { planned, completed },
      finance: sumByType(finances),
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { dashboardRouter };
