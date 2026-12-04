import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/gestionamp/activityController.js + routes/gestionamp/activityRoutes.js
// + models/gestionamp/Activity.js (Express/Mongoose). Stockage : Cloudflare D1
// (binding "DB"), table "gestionamp_activities" (migration 0006).
//
// Multi-tenant : côté Express, middlewares/gestionamp/spaceMiddleware.js pose
// req.spaceFilter ({} pour ADMIN, { coordinationCommunaleId } pour EC,
// { institutionSpecialiseeId } pour IS) à partir de req.user, lui-même rempli
// par un authMiddleware Express qui relit gestionamp_users en base. Ici, pas
// de requête DB : coordinationCommunaleId / institutionSpecialiseeId sont lus
// directement depuis le payload JWT (c.get("user"), posé par authMiddleware()
// de ce portage) comme indiqué dans la consigne — c'est strictement
// équivalent puisque ces IDs sont justement les valeurs stockées en base lors
// du login (voir auth.routes.js) et ne changent pas entre deux requêtes avec
// le même token.
//
// Pas de JOIN vers gestionamp_coordinations / gestionamp_institutions (voir
// migration 0006) : les IDs restent bruts, jamais peuplés, comme partout
// ailleurs dans ce portage (getActivities ne peut donc pas faire l'équivalent
// de .populate("createdBy", "name role") du contrôleur Express — on renvoie
// created_by brut ; un portage ultérieur pourra faire un JOIN manuel vers
// gestionamp_users si le besoin se confirme côté frontend).

const activityRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToActivity(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    coordinationCommunaleId: row.coordination_communale_id,
    institutionSpecialiseeId: row.institution_specialisee_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Équivalent de spaceMiddleware.js : calcule le filtre d'espace à partir du
// payload JWT (c.get("user")). Retourne null (+ réponse déjà envoyée) si le
// rôle n'a pas d'espace associé.
function getSpaceFilter(c) {
  const user = c.get("user");
  if (user.role === "ADMIN") {
    return { coordinationCommunaleId: undefined, institutionSpecialiseeId: undefined, isAdmin: true };
  }
  if (user.role === "EC") {
    if (!user.coordinationCommunaleId) return null;
    return { coordinationCommunaleId: user.coordinationCommunaleId, institutionSpecialiseeId: undefined, isAdmin: false };
  }
  if (user.role === "IS") {
    if (!user.institutionSpecialiseeId) return null;
    return { coordinationCommunaleId: undefined, institutionSpecialiseeId: user.institutionSpecialiseeId, isAdmin: false };
  }
  return null;
}

activityRouter.use("*", authMiddleware());

// --- POST /gestionamp/api/activities --- ADMIN / EC / IS
activityRouter.post("/", requireRole("ADMIN", "EC", "IS"), async (c) => {
  try {
    const user = c.get("user");
    const spaceFilter = getSpaceFilter(c);
    if (!spaceFilter) {
      return c.json({ message: "Accès refusé : aucune coordination communale ou institution spécialisée associée" }, 403);
    }

    const body = await c.req.json().catch(() => ({}));

    // Comme côté Express (Activity.create({ ...req.body, ...req.spaceFilter })) :
    // le filtre d'espace écrase les champs envoyés dans le body pour EC/IS ;
    // pour ADMIN (spaceFilter vide), les valeurs du body sont utilisées telles
    // quelles (un ADMIN doit explicitement fournir CC ou IS).
    const coordinationCommunaleId = spaceFilter.isAdmin
      ? body.coordinationCommunaleId ?? null
      : spaceFilter.coordinationCommunaleId ?? null;
    const institutionSpecialiseeId = spaceFilter.isAdmin
      ? body.institutionSpecialiseeId ?? null
      : spaceFilter.institutionSpecialiseeId ?? null;

    // Port de ActivitySchema.pre("validate") : CC xor IS, jamais les deux,
    // jamais aucun des deux.
    const hasCC = !!coordinationCommunaleId;
    const hasIS = !!institutionSpecialiseeId;
    if (hasCC === hasIS) {
      return c.json(
        {
          message: "Erreur lors de la création de l'activité",
          error: "Une activité doit être liée soit à une Coordination Communale soit à une Institution Spécialisée",
        },
        400
      );
    }

    if (!body.title || !String(body.title).trim()) {
      return c.json({ message: "Erreur lors de la création de l'activité", error: "title requis" }, 400);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO gestionamp_activities
       (id, title, description, status, coordination_communale_id, institution_specialisee_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        String(body.title).trim(),
        body.description || "",
        coordinationCommunaleId,
        institutionSpecialiseeId,
        user.id,
        now,
        now
      )
      .run();

    const created = await c.env.DB.prepare("SELECT * FROM gestionamp_activities WHERE id = ?").bind(id).first();
    return c.json(rowToActivity(created), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur lors de la création de l'activité", error: error.message }, 400);
  }
});

// --- GET /gestionamp/api/activities --- ADMIN / EC / IS (filtré par espace)
activityRouter.get("/", requireRole("ADMIN", "EC", "IS"), async (c) => {
  try {
    const spaceFilter = getSpaceFilter(c);
    if (!spaceFilter) {
      return c.json({ message: "Accès refusé : aucune coordination communale ou institution spécialisée associée" }, 403);
    }

    let query = "SELECT * FROM gestionamp_activities";
    const binds = [];
    if (!spaceFilter.isAdmin) {
      if (spaceFilter.coordinationCommunaleId) {
        query += " WHERE coordination_communale_id = ?";
        binds.push(spaceFilter.coordinationCommunaleId);
      } else {
        query += " WHERE institution_specialisee_id = ?";
        binds.push(spaceFilter.institutionSpecialiseeId);
      }
    }
    query += " ORDER BY created_at DESC";

    const stmt = binds.length ? c.env.DB.prepare(query).bind(...binds) : c.env.DB.prepare(query);
    const { results } = await stmt.all();
    return c.json(results.map(rowToActivity));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /gestionamp/api/activities/:id/submit --- EC / IS
activityRouter.patch("/:id/submit", requireRole("EC", "IS"), async (c) => {
  try {
    const spaceFilter = getSpaceFilter(c);
    if (!spaceFilter) {
      return c.json({ message: "Accès refusé : aucune coordination communale ou institution spécialisée associée" }, 403);
    }

    const id = c.req.param("id");
    let query = "SELECT * FROM gestionamp_activities WHERE id = ?";
    const binds = [id];
    if (spaceFilter.coordinationCommunaleId) {
      query += " AND coordination_communale_id = ?";
      binds.push(spaceFilter.coordinationCommunaleId);
    } else {
      query += " AND institution_specialisee_id = ?";
      binds.push(spaceFilter.institutionSpecialiseeId);
    }

    const activity = await c.env.DB.prepare(query).bind(...binds).first();
    if (!activity) {
      return c.json({ message: "Activité introuvable" }, 404);
    }

    await c.env.DB.prepare("UPDATE gestionamp_activities SET status = 'SUBMITTED', updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), id)
      .run();

    return c.json({ message: "Activité soumise avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /gestionamp/api/activities/:id/validate --- ADMIN
activityRouter.patch("/:id/validate", requireRole("ADMIN"), async (c) => {
  try {
    const id = c.req.param("id");
    const activity = await c.env.DB.prepare("SELECT * FROM gestionamp_activities WHERE id = ?").bind(id).first();
    if (!activity) {
      return c.json({ message: "Activité introuvable" }, 404);
    }

    await c.env.DB.prepare("UPDATE gestionamp_activities SET status = 'VALIDATED', updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), id)
      .run();

    return c.json({ message: "Activité validée avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { activityRouter };
