import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/gestionamp/reportController.js + routes/gestionamp/reportRoutes.js
// (Express) vers Hono/D1. Stockage : Cloudflare D1 (binding "DB"), table
// "gestionamp_reports" (migration 0008).
//
// spaceMiddleware.js (Express) n'a pas d'équivalent partagé encore porté ici
// (comme auth.routes.js/user.routes.js, pas de fichier middleware dédié) —
// on reproduit sa logique inline via buildSpaceFilter(user), à partir de
// c.get("user") posé par authMiddleware() (payload JWT contient déjà
// coordinationCommunaleId / institutionSpecialiseeId bruts, voir auth.routes.js).
// ADMIN -> pas de filtre (accès global) ; EC/IS -> filtre sur leur propre
// espace ; 403 si EC/IS sans espace associé, comme côté Express.
//
// downloadReport (Express) appelle generateReportData() qui agrège
// Activity/Finance. Les tables gestionamp_activities / gestionamp_finances
// sont portées en parallèle par d'autres agents et peuvent ne pas encore
// exister au moment où ce fichier est déployé : la génération des données
// agrégées est donc protégée par try/catch (même pattern que getUsage() dans
// spaceCrud.helper.js) et dégrade silencieusement à des compteurs à 0 plutôt
// que de faire échouer tout le téléchargement.

const reportRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToReport(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    year: row.year,
    coordinationCommunaleId: row.coordination_communale_id,
    institutionSpecialiseeId: row.institution_specialisee_id,
    status: row.status,
    generatedBy: row.generated_by,
    validatedBy: row.validated_by,
    validatedAt: row.validated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Retourne { filterSql, filterParams } ou null si rôle non autorisé (403 déjà envoyé).
function buildSpaceFilter(c, user) {
  if (user.role === "ADMIN") {
    return { filterSql: "", filterParams: [] };
  }

  if (user.role === "EC") {
    if (!user.coordinationCommunaleId) {
      return { error: c.json({ message: "Accès refusé : aucune coordination communale associée" }, 403) };
    }
    return {
      filterSql: " AND coordination_communale_id = ?",
      filterParams: [user.coordinationCommunaleId],
    };
  }

  if (user.role === "IS") {
    if (!user.institutionSpecialiseeId) {
      return { error: c.json({ message: "Accès refusé : aucune institution spécialisée associée" }, 403) };
    }
    return {
      filterSql: " AND institution_specialisee_id = ?",
      filterParams: [user.institutionSpecialiseeId],
    };
  }

  return { error: c.json({ message: "Accès refusé : rôle non autorisé" }, 403) };
}

async function generateReportData(c, { year, filterSql, filterParams }) {
  const start = `${year}-01-01`;
  const end = `${year}-12-31T23:59:59.999Z`;

  let activitiesCount = 0;
  try {
    const row = await c.env.DB.prepare(
      `SELECT COUNT(*) as count FROM gestionamp_activities WHERE created_at >= ? AND created_at <= ?${filterSql}`
    )
      .bind(start, end, ...filterParams)
      .first();
    activitiesCount = row ? row.count : 0;
  } catch (error) {
    // Table gestionamp_activities peut ne pas encore exister (portage en parallèle).
    console.error("gestionamp_activities indisponible pour generateReportData:", error.message);
  }

  let totalIncome = 0;
  let totalExpense = 0;
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT type, amount FROM gestionamp_finances WHERE created_at >= ? AND created_at <= ?${filterSql}`
    )
      .bind(start, end, ...filterParams)
      .all();
    for (const f of results) {
      if (f.type === "INCOME") totalIncome += f.amount;
      if (f.type === "EXPENSE") totalExpense += f.amount;
    }
  } catch (error) {
    // Table gestionamp_finances peut ne pas encore exister (portage en parallèle).
    console.error("gestionamp_finances indisponible pour generateReportData:", error.message);
  }

  return {
    activitiesCount,
    totalIncome,
    totalExpense,
    balance: totalIncome - totalExpense,
  };
}

// --- POST /gestionamp/api/reports --- (EC / IS)
reportRouter.post("/", authMiddleware(), requireRole("EC", "IS"), async (c) => {
  try {
    const user = c.get("user");
    const space = buildSpaceFilter(c, user);
    if (space.error) return space.error;

    const body = await c.req.json().catch(() => ({}));
    const { year } = body;
    if (!year) {
      return c.json({ message: "L'année (year) est requise" }, 400);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO gestionamp_reports
       (id, year, coordination_communale_id, institution_specialisee_id, status, generated_by, validated_by, validated_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'DRAFT', ?, NULL, NULL, ?, ?)`
    )
      .bind(
        id,
        year,
        user.role === "EC" ? user.coordinationCommunaleId : null,
        user.role === "IS" ? user.institutionSpecialiseeId : null,
        user.id,
        now,
        now
      )
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM gestionamp_reports WHERE id = ?").bind(id).first();
    return c.json(rowToReport(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /gestionamp/api/reports --- (EC / IS / ADMIN, par espace)
reportRouter.get("/", authMiddleware(), requireRole("EC", "IS", "ADMIN"), async (c) => {
  try {
    const user = c.get("user");
    const space = buildSpaceFilter(c, user);
    if (space.error) return space.error;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM gestionamp_reports WHERE 1=1${space.filterSql} ORDER BY year DESC`
    )
      .bind(...space.filterParams)
      .all();

    return c.json(results.map(rowToReport));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /gestionamp/api/reports/:id/validate --- (ADMIN)
reportRouter.put("/:id/validate", authMiddleware(), requireRole("ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const report = await c.env.DB.prepare("SELECT * FROM gestionamp_reports WHERE id = ?").bind(id).first();
    if (!report) {
      return c.json({ message: "Rapport introuvable" }, 404);
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE gestionamp_reports SET status = 'VALIDATED', validated_by = ?, validated_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(user.id, now, now, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM gestionamp_reports WHERE id = ?").bind(id).first();
    return c.json(rowToReport(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /gestionamp/api/reports/:id/download --- (EC / IS / ADMIN, uniquement si VALIDÉ et dans le bon espace)
reportRouter.get("/:id/download", authMiddleware(), requireRole("EC", "IS", "ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const space = buildSpaceFilter(c, user);
    if (space.error) return space.error;

    const report = await c.env.DB.prepare(
      `SELECT * FROM gestionamp_reports WHERE id = ? AND status = 'VALIDATED'${space.filterSql}`
    )
      .bind(id, ...space.filterParams)
      .first();

    if (!report) {
      return c.json({ message: "Rapport non validé ou hors espace" }, 403);
    }

    const data = await generateReportData(c, {
      year: report.year,
      filterSql: space.filterSql,
      filterParams: space.filterParams,
    });

    return c.json({
      report: rowToReport(report),
      data,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { reportRouter };
