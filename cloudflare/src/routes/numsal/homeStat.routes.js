import { Hono } from "hono";
import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de routes/numsal/homeStatRoutes.js + controllers/numsal/homeStatController.js
// (Express). Chiffres-clés de la page d'accueil publique NumSAL — lecture publique,
// gestion (créer/modifier/supprimer/réordonner) réservée à l'ADMIN, même schéma que
// le module Partenaires. Stockage : Cloudflare D1, table "numsal_home_stats"
// (colonne "order_num" car "order" est réservé en SQL — voir migration 0024).
const homeStatRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToStat(row) {
  if (!row) return null;
  return { ...row, _id: row.id, order: row.order_num };
}

// --- Public : GET / (listHomeStats) ---
homeStatRouter.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_home_stats ORDER BY order_num ASC, created_at ASC"
    ).all();
    return c.json({ items: results.map(rowToStat) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

const adminHomeStat = new Hono();
adminHomeStat.use("*", authMiddleware());
adminHomeStat.use("*", requireRole("ADMIN"));

// --- ADMIN : POST / (createHomeStat) ---
adminHomeStat.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { label, value, icon } = body;

    if (!label || !value) return c.json({ message: "Le libellé et la valeur sont requis" }, 400);

    const last = await c.env.DB.prepare(
      "SELECT order_num FROM numsal_home_stats ORDER BY order_num DESC LIMIT 1"
    ).first();
    const order = last ? last.order_num + 1 : 0;

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      "INSERT INTO numsal_home_stats (id, label, value, icon, order_num, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(id, label, value, icon || "", order, now, now)
      .run();

    return c.json(
      rowToStat({ id, label, value, icon: icon || "", order_num: order, created_at: now, updated_at: now }),
      201
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- ADMIN : PUT /reorder (reorderHomeStats) — déclaré avant "/:id" ---
adminHomeStat.put("/reorder", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { statIds } = body;

    const { total } = await c.env.DB.prepare("SELECT COUNT(*) as total FROM numsal_home_stats").first();
    if (!Array.isArray(statIds) || statIds.length !== total) {
      return c.json({ message: "statIds doit contenir exactement toutes les statistiques" }, 400);
    }

    await Promise.all(
      statIds.map((id, index) =>
        c.env.DB.prepare("UPDATE numsal_home_stats SET order_num = ? WHERE id = ?").bind(index, id).run()
      )
    );

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM numsal_home_stats ORDER BY order_num ASC"
    ).all();
    return c.json({ items: results.map(rowToStat) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- ADMIN : PUT /:id (updateHomeStat) ---
adminHomeStat.put("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const stat = await c.env.DB.prepare("SELECT * FROM numsal_home_stats WHERE id = ?").bind(id).first();
    if (!stat) return c.json({ message: "Statistique introuvable" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const { label, value, icon } = body;

    const nextLabel = label !== undefined ? label : stat.label;
    const nextValue = value !== undefined ? value : stat.value;
    const nextIcon = icon !== undefined ? icon : stat.icon;
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      "UPDATE numsal_home_stats SET label = ?, value = ?, icon = ?, updated_at = ? WHERE id = ?"
    )
      .bind(nextLabel, nextValue, nextIcon, now, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM numsal_home_stats WHERE id = ?").bind(id).first();
    return c.json(rowToStat(updated));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- ADMIN : DELETE /:id (deleteHomeStat) ---
adminHomeStat.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const stat = await c.env.DB.prepare("SELECT id FROM numsal_home_stats WHERE id = ?").bind(id).first();
    if (!stat) return c.json({ message: "Statistique introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM numsal_home_stats WHERE id = ?").bind(id).run();
    return c.json({ message: "Statistique supprimée avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

homeStatRouter.route("/", adminHomeStat);

export { homeStatRouter };
