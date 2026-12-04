import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/gestionamp/makeSpaceCrud.js (Express) vers Hono/D1.
// Fabrique de routeur CRUD pour les "espaces" gestionamp (Coordination
// Communale, Institution Spécialisée) : mêmes opérations (lister/créer/
// modifier/supprimer/désactiver/vérifier l'utilisation), seul le nom de la
// table et le champ métier (commune/domaine) changent. Réservé ADMIN.
//
// getUsage(c, id) (remplace l'ancien isInUse(id) booléen, décision
// utilisateur 2026-09-30) retourne le détail de ce qui est rattaché à
// l'espace (comptes gestionamp_users + activités gestionamp_activities),
// utilisé à la fois pour bloquer la suppression ET pour l'exposer via
// GET /:id/usage, consulté par l'admin AVANT de décider de désactiver
// plutôt que de tenter de supprimer.

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

export function createSpaceRouter({ Hono, table, fkColumn, fieldColumn, notFoundLabel }) {
  const router = new Hono();

  async function getUsage(c, id) {
    const users = await c.env.DB.prepare(
      `SELECT name, role FROM gestionamp_users WHERE ${fkColumn} = ?`
    )
      .bind(id)
      .all();

    let activities = { results: [] };
    try {
      activities = await c.env.DB.prepare(
        `SELECT title, status FROM gestionamp_activities WHERE ${fkColumn} = ? LIMIT 50`
      )
        .bind(id)
        .all();
    } catch (error) {
      // La table gestionamp_activities peut ne pas encore exister (livrée par
      // une migration en parallèle) — ne pas bloquer usage/remove pour autant.
      console.error(`gestionamp_activities indisponible pour getUsage(${table}):`, error.message);
    }

    return {
      userCount: users.results.length,
      activityCount: activities.results.length,
      users: users.results,
      activities: activities.results,
    };
  }

  router.use("*", authMiddleware());
  router.use("*", requireRole("ADMIN"));

  // --- GET / ---
  router.get("/", async (c) => {
    try {
      const { results } = await c.env.DB.prepare(`SELECT * FROM ${table} ORDER BY name ASC`).all();
      return c.json(results.map((row) => ({ ...row, _id: row.id })));
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  // --- POST / ---
  router.post("/", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const { name, description } = body;
      const fieldValue = body[fieldColumn === "commune" ? "commune" : "domaine"];

      if (!name) {
        return c.json({ message: "Le nom est requis" }, 400);
      }

      const existing = await c.env.DB.prepare(`SELECT id FROM ${table} WHERE name = ?`).bind(name).first();
      if (existing) {
        return c.json({ message: "Ce nom existe déjà" }, 409);
      }

      const id = genId();
      const now = new Date().toISOString();

      await c.env.DB.prepare(
        `INSERT INTO ${table} (id, name, ${fieldColumn}, description, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
        .bind(id, name, fieldValue || null, description || null, now, now)
        .run();

      const created = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      return c.json({ ...created, _id: created.id }, 201);
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  // --- PUT /:id ---
  router.put("/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const item = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      if (!item) return c.json({ message: `${notFoundLabel} non trouvée` }, 404);

      const body = await c.req.json().catch(() => ({}));
      const { name, description } = body;
      const fieldValue = body[fieldColumn === "commune" ? "commune" : "domaine"];

      const nextName = name || item.name;
      if (name && name !== item.name) {
        const taken = await c.env.DB.prepare(`SELECT id FROM ${table} WHERE name = ? AND id != ?`)
          .bind(name, id)
          .first();
        if (taken) {
          return c.json({ message: "Ce nom existe déjà" }, 409);
        }
      }

      const now = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE ${table} SET name = ?, ${fieldColumn} = ?, description = ?, updated_at = ? WHERE id = ?`
      )
        .bind(
          nextName,
          fieldValue !== undefined ? fieldValue : item[fieldColumn],
          description !== undefined ? description : item.description,
          now,
          id
        )
        .run();

      const updated = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      return c.json({ ...updated, _id: updated.id });
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  // --- GET /:id/usage ---
  router.get("/:id/usage", async (c) => {
    try {
      const id = c.req.param("id");
      const data = await getUsage(c, id);
      return c.json(data);
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  // --- PATCH /:id/status ---
  router.patch("/:id/status", async (c) => {
    try {
      const id = c.req.param("id");
      const item = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      if (!item) return c.json({ message: `${notFoundLabel} non trouvée` }, 404);

      const nextActive = item.is_active ? 0 : 1;
      await c.env.DB.prepare(`UPDATE ${table} SET is_active = ?, updated_at = ? WHERE id = ?`)
        .bind(nextActive, new Date().toISOString(), id)
        .run();

      return c.json({
        success: true,
        isActive: Boolean(nextActive),
        message: `${notFoundLabel} ${nextActive ? "activée" : "désactivée"}`,
      });
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  // --- DELETE /:id ---
  router.delete("/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const data = await getUsage(c, id);
      if (data.userCount > 0 || data.activityCount > 0) {
        return c.json(
          {
            message: `Impossible de supprimer : ${data.userCount} compte(s) et ${data.activityCount} activité(s) encore rattaché(e)s à cette ${notFoundLabel.toLowerCase()}. Vérifiez le détail ("🔍 Vérifier"), retirez/réaffectez ces comptes, ou désactivez cet espace à la place.`,
            usage: data,
          },
          409
        );
      }

      const item = await c.env.DB.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first();
      if (!item) return c.json({ message: `${notFoundLabel} non trouvée` }, 404);

      await c.env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
      return c.json({ success: true, message: `${notFoundLabel} supprimée` });
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  return router;
}
