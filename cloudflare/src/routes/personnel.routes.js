import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine "personnel" (Express: controllers/personnelController.js +
// routes/personnelRoute.js + models/personnel.js). Stockage : Cloudflare D1
// (binding "DB"), table "personnel" (migration 0035). Toutes les routes
// ADMIN + EDITOR (requireStaff côté Express).
const personnelRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToPersonnel(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    category: row.category,
    status: row.status,
    hiredAt: row.hired_at,
    notes: row.notes,
    sourceJobPostingId: row.source_job_posting_id,
    sourceApplicationId: row.source_application_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

personnelRouter.use("*", authMiddleware());
personnelRouter.use("*", requireRole("ADMIN", "EDITOR"));

// --- GET /categories --- (listCategories)
personnelRouter.get("/categories", async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      "SELECT DISTINCT category FROM personnel WHERE category IS NOT NULL AND category != '' ORDER BY category ASC"
    ).all();
    return c.json({ categories: results.map((r) => r.category) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET / --- (listPersonnel)
personnelRouter.get("/", async (c) => {
  try {
    const category = c.req.query("category");
    const status = c.req.query("status");
    const search = c.req.query("search");

    const conditions = [];
    const params = [];
    if (category) {
      conditions.push("category = ?");
      params.push(category);
    }
    if (status) {
      conditions.push("status = ?");
      params.push(status);
    }
    if (search?.trim()) {
      const like = `%${search.trim()}%`;
      conditions.push("(first_name LIKE ? OR last_name LIKE ? OR email LIKE ? OR phone LIKE ?)");
      params.push(like, like, like, like);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM personnel ${where} ORDER BY created_at DESC`
    )
      .bind(...params)
      .all();

    return c.json({ items: results.map(rowToPersonnel) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST / --- (createPersonnel)
personnelRouter.post("/", async (c) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { firstName, lastName, email, phone, category, status, hiredAt, notes } = body;

    if (!firstName || !lastName || !email || !category) {
      return c.json({ message: "Prénom, nom, email et catégorie requis" }, 400);
    }

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO personnel
       (id, first_name, last_name, email, phone, category, status, hired_at, notes, source_job_posting_id, source_application_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`
    )
      .bind(
        id,
        firstName,
        lastName,
        email,
        phone || "",
        category,
        status || "ACTIF",
        hiredAt || now,
        notes || "",
        user?.id || user?.sub || null,
        now,
        now
      )
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM personnel WHERE id = ?").bind(id).first();
    return c.json(rowToPersonnel(row), 201);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /:id --- (updatePersonnel)
personnelRouter.put("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM personnel WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Membre du personnel introuvable" }, 404);

    const body = await c.req.json().catch(() => ({}));
    const { firstName, lastName, email, phone, category, status, hiredAt, notes } = body;
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE personnel SET first_name = ?, last_name = ?, email = ?, phone = ?, category = ?, status = ?, hired_at = ?, notes = ?, updated_at = ? WHERE id = ?`
    )
      .bind(
        firstName ?? existing.first_name,
        lastName ?? existing.last_name,
        email ?? existing.email,
        phone ?? existing.phone,
        category ?? existing.category,
        status ?? existing.status,
        hiredAt ?? existing.hired_at,
        notes ?? existing.notes,
        now,
        id
      )
      .run();

    const row = await c.env.DB.prepare("SELECT * FROM personnel WHERE id = ?").bind(id).first();
    return c.json(rowToPersonnel(row));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /:id --- (deletePersonnel)
personnelRouter.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT id FROM personnel WHERE id = ?").bind(id).first();
    if (!existing) return c.json({ message: "Membre du personnel introuvable" }, 404);

    await c.env.DB.prepare("DELETE FROM personnel WHERE id = ?").bind(id).run();
    return c.json({ success: true, message: "Membre du personnel supprimé" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { personnelRouter };
