import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/gestionamp/financeController.js + routes/gestionamp/financeRoutes.js
// (Express). Stockage : Cloudflare D1 (binding "DB"), table "gestionamp_finances"
// (migration 0007).
//
// Hypothèses/simplifications assumées :
// - Pas de middleware "spaceMiddleware" côté Workers (n'existe pas encore dans
//   cloudflare/src/middleware/) : son rôle (restreindre les requêtes EC/IS à leur
//   propre espace) est reproduit ici directement à partir de c.get("user") posé par
//   authMiddleware (payload JWT : role, coordinationCommunaleId, institutionSpecialiseeId
//   — voir auth.routes.js/generateToken). ADMIN voit tout, EC/IS voient uniquement leur
//   coordination_communale_id / institution_specialisee_id.
// - gestionamp_activities (table portée en parallèle par un autre agent) est supposée
//   avoir au minimum les colonnes id, coordination_communale_id, institution_specialisee_id,
//   title, status — mêmes noms snake_case que le reste du portage. Si son schéma diffère,
//   seule la vérification d'existence de l'activité dans createFinance et l'enrichissement
//   optionnel du listing (activityTitle/activityStatus) seraient à ajuster.
// - Comme dans Finance.js (pre("validate")), une finance doit être liée XOR à une
//   coordination communale XOR à une institution spécialisée. Cette règle est portée en
//   dur ici (pas de CHECK SQL), appliquée à partir de l'activité trouvée — jamais depuis
//   des champs coordinationCommunaleId/institutionSpecialiseeId envoyés par le client.
// - Pas de .populate("activityId", "title status") possible en D1 sans JOIN explicite
//   (consigne : aucune colonne référencée n'est jointe). getFinances fait donc une
//   seconde requête best-effort sur gestionamp_activities pour annoter chaque ligne de
//   activityTitle/activityStatus ; si la table n'existe pas encore (portage pas fini
//   côté activités), le champ reste simplement null plutôt que de faire échouer toute
//   la requête.

const financeRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToFinance(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    activityId: row.activity_id,
    type: row.type,
    amount: row.amount,
    description: row.description,
    coordinationCommunaleId: row.coordination_communale_id,
    institutionSpecialiseeId: row.institution_specialisee_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Equivalent de req.spaceFilter (spaceMiddleware Express) : renvoie une clause SQL
// (fragment + bindings) restreignant les lignes "espace" (coordination/institution)
// à celui de l'utilisateur courant. ADMIN : aucune restriction.
function spaceFilterSql(user) {
  if (user.role === "EC") {
    return { clause: "coordination_communale_id = ?", params: [user.coordinationCommunaleId] };
  }
  if (user.role === "IS") {
    return { clause: "institution_specialisee_id = ?", params: [user.institutionSpecialiseeId] };
  }
  return { clause: "1 = 1", params: [] };
}

financeRouter.use("*", authMiddleware());

// --- POST /gestionamp/api/finances --- EC / IS
financeRouter.post("/", requireRole("EC", "IS"), async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { activityId, type, amount, description } = body;

    if (!activityId || !["INCOME", "EXPENSE"].includes(type) || typeof amount !== "number" || amount < 0) {
      return c.json({ message: "Champs invalides (activityId, type, amount requis)" }, 400);
    }

    const { clause, params } = spaceFilterSql(user);
    let activity;
    try {
      activity = await c.env.DB.prepare(`SELECT * FROM gestionamp_activities WHERE id = ? AND ${clause}`)
        .bind(activityId, ...params)
        .first();
    } catch (e) {
      // gestionamp_activities pas encore porté/migré : voir commentaire en tête de fichier.
      console.error("gestionamp_activities indisponible:", e.message);
      return c.json({ message: "Service activités indisponible" }, 503);
    }

    if (!activity) {
      return c.json({ message: "Activité introuvable ou hors de votre espace" }, 404);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO gestionamp_finances
       (id, activity_id, type, amount, description, coordination_communale_id, institution_specialisee_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        activityId,
        type,
        amount,
        description || "",
        activity.coordination_communale_id || null,
        activity.institution_specialisee_id || null,
        user.id,
        now,
        now
      )
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM gestionamp_finances WHERE id = ?").bind(id).first();
    return c.json(rowToFinance(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur lors de l'enregistrement financier", error: error.message }, 400);
  }
});

// --- GET /gestionamp/api/finances --- EC / IS / ADMIN
financeRouter.get("/", requireRole("EC", "IS", "ADMIN"), async (c) => {
  try {
    const user = c.get("user");
    const { clause, params } = spaceFilterSql(user);

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM gestionamp_finances WHERE ${clause} ORDER BY created_at DESC`
    )
      .bind(...params)
      .all();

    const finances = results.map(rowToFinance);

    // Enrichissement best-effort (équivalent populate("activityId", "title status")) :
    // voir commentaire en tête de fichier.
    try {
      const activityIds = [...new Set(finances.map((f) => f.activityId).filter(Boolean))];
      const activityById = new Map();
      if (activityIds.length) {
        const placeholders = activityIds.map(() => "?").join(",");
        const { results: activities } = await c.env.DB.prepare(
          `SELECT id, title, status FROM gestionamp_activities WHERE id IN (${placeholders})`
        )
          .bind(...activityIds)
          .all();
        for (const a of activities) activityById.set(a.id, a);
      }

      for (const f of finances) {
        const activity = activityById.get(f.activityId);
        f.activityTitle = activity ? activity.title : null;
        f.activityStatus = activity ? activity.status : null;
      }
    } catch (e) {
      console.error("Enrichissement activité impossible:", e.message);
    }

    return c.json(finances);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /gestionamp/api/finances/summary --- EC / IS / ADMIN
financeRouter.get("/summary", requireRole("EC", "IS", "ADMIN"), async (c) => {
  try {
    const user = c.get("user");
    const { clause, params } = spaceFilterSql(user);

    const { results } = await c.env.DB.prepare(
      `SELECT type, amount FROM gestionamp_finances WHERE ${clause}`
    )
      .bind(...params)
      .all();

    const totalIncomes = results
      .filter((f) => f.type === "INCOME")
      .reduce((sum, f) => sum + f.amount, 0);
    const totalExpenses = results
      .filter((f) => f.type === "EXPENSE")
      .reduce((sum, f) => sum + f.amount, 0);

    return c.json({
      totalIncomes,
      totalExpenses,
      balance: totalIncomes - totalExpenses,
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { financeRouter };
