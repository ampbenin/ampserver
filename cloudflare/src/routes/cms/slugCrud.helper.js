import { authMiddleware, requireRole } from "../../middleware/auth.js";

// Port de controllers/cms/makeSlugCrud.js (Express/Mongoose) vers Hono/D1.
// Fabrique de routeur CRUD pour les collections CMS "à slug" (Programme,
// Institution...) qui partagent exactement la même forme : liste publique
// triée par `order`, détail public par slug, CRUD admin complet réservé
// ADMIN+EDITOR. Mêmes principes que src/routes/gestionamp/spaceCrud.helper.js
// mais sans notion d'"usage" (pas de rattachement d'autres tables ici).
//
// `extraColumns` décrit les colonnes propres à chaque collection au-delà du
// tronc commun (slug/description/image/order/status/translations/updated_by/
// created_at/updated_at) : ex. `title` pour Programme, `name`+`missions`
// (JSON) pour Institution.

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function parseTranslations(value) {
  if (value == null) return {};
  try {
    return typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return {};
  }
}

export function createSlugCrudRouter({ Hono, table, notFoundLabel, extraColumns }) {
  const router = new Hono();

  // extraColumns: [{ column, field, json }]
  // - column: nom colonne SQL
  // - field: nom champ attendu dans req.body (souvent identique à column)
  // - json: si true, le champ est (dé)sérialisé en JSON texte (ex: missions)

  function rowToJson(row) {
    if (!row) return row;
    const out = { ...row };
    out._id = row.id;
    out.translations = parseTranslations(row.translations);
    for (const { column, json } of extraColumns) {
      if (json) out[column] = parseTranslations(row[column]) || [];
    }
    out.status = row.status;
    return out;
  }

  function extraValuesFromBody(body, existing) {
    return extraColumns.map(({ column, field, json }) => {
      const raw = body[field] !== undefined ? body[field] : existing ? existing[column] : undefined;
      if (json) {
        if (body[field] !== undefined) return JSON.stringify(body[field] ?? []);
        return existing ? existing[column] : "[]";
      }
      return raw !== undefined ? raw : existing ? existing[column] : null;
    });
  }

  // --- GET / (public, PUBLISHED uniquement, trié par order) ---
  router.get("/", async (c) => {
    try {
      const { results } = await c.env.DB.prepare(
        `SELECT * FROM ${table} WHERE status = 'PUBLISHED' ORDER BY "order" ASC`
      ).all();
      return c.json({ success: true, items: results.map(rowToJson) });
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  // --- Routes admin : ADMIN+EDITOR ---
  // IMPORTANT : montées (router.route plus bas) AVANT le handler générique
  // GET /:slug défini plus bas, sinon Hono ferait correspondre "/admin"
  // lui-même au paramètre :slug.
  const admin = new Hono();
  admin.use("*", authMiddleware());
  admin.use("*", requireRole("ADMIN", "EDITOR"));

  admin.get("/", async (c) => {
    try {
      const { results } = await c.env.DB.prepare(
        `SELECT * FROM ${table} ORDER BY "order" ASC, created_at DESC`
      ).all();
      return c.json({ success: true, items: results.map(rowToJson) });
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  admin.get("/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const item = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      if (!item) return c.json({ message: `${notFoundLabel} non trouvé` }, 404);
      return c.json(rowToJson(item));
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  admin.post("/", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const user = c.get("user");

      if (!body.slug) {
        return c.json({ message: "Le slug est requis" }, 400);
      }

      const existing = await c.env.DB.prepare(`SELECT id FROM ${table} WHERE slug = ?`)
        .bind(body.slug)
        .first();
      if (existing) {
        return c.json({ message: "Ce slug existe déjà" }, 409);
      }

      const id = genId();
      const now = new Date().toISOString();
      const extraCols = extraColumns.map((e) => e.column);
      const extraVals = extraValuesFromBody(body, null);

      const columns = [
        "id",
        "slug",
        ...extraCols,
        "description",
        "image",
        '"order"',
        "status",
        "translations",
        "updated_by",
        "created_at",
        "updated_at",
      ];
      const placeholders = columns.map(() => "?").join(", ");
      const values = [
        id,
        body.slug,
        ...extraVals,
        body.description ?? "",
        body.image ?? "",
        body.order ?? 0,
        body.status ?? "DRAFT",
        JSON.stringify(body.translations ?? {}),
        user?.id ?? null,
        now,
        now,
      ];

      await c.env.DB.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`
      )
        .bind(...values)
        .run();

      const created = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      return c.json(rowToJson(created), 201);
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  admin.put("/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const existing = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      if (!existing) return c.json({ message: `${notFoundLabel} non trouvé` }, 404);

      const body = await c.req.json().catch(() => ({}));
      const user = c.get("user");

      if (body.slug && body.slug !== existing.slug) {
        const taken = await c.env.DB.prepare(`SELECT id FROM ${table} WHERE slug = ? AND id != ?`)
          .bind(body.slug, id)
          .first();
        if (taken) {
          return c.json({ message: "Ce slug existe déjà" }, 409);
        }
      }

      const now = new Date().toISOString();
      const extraCols = extraColumns.map((e) => e.column);
      const extraVals = extraValuesFromBody(body, existing);

      const setClauses = [
        "slug = ?",
        ...extraCols.map((col) => `${col === "order" ? '"order"' : col} = ?`),
        "description = ?",
        "image = ?",
        '"order" = ?',
        "status = ?",
        "translations = ?",
        "updated_by = ?",
        "updated_at = ?",
      ];
      const values = [
        body.slug ?? existing.slug,
        ...extraVals,
        body.description !== undefined ? body.description : existing.description,
        body.image !== undefined ? body.image : existing.image,
        body.order !== undefined ? body.order : existing.order,
        body.status !== undefined ? body.status : existing.status,
        body.translations !== undefined ? JSON.stringify(body.translations) : existing.translations,
        user?.id ?? existing.updated_by,
        now,
        id,
      ];

      await c.env.DB.prepare(`UPDATE ${table} SET ${setClauses.join(", ")} WHERE id = ?`)
        .bind(...values)
        .run();

      const updated = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      return c.json(rowToJson(updated));
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  admin.delete("/:id", async (c) => {
    try {
      const id = c.req.param("id");
      const item = await c.env.DB.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first();
      if (!item) return c.json({ message: `${notFoundLabel} non trouvé` }, 404);

      await c.env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
      return c.json({ success: true, message: `${notFoundLabel} supprimé` });
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  router.route("/admin", admin);

  // --- GET /:slug (public, PUBLISHED uniquement) ---
  // Enregistré APRÈS /admin ci-dessus pour ne pas intercepter "/admin".
  router.get("/:slug", async (c) => {
    try {
      const slug = c.req.param("slug");
      const item = await c.env.DB.prepare(
        `SELECT * FROM ${table} WHERE slug = ? AND status = 'PUBLISHED'`
      )
        .bind(slug)
        .first();
      if (!item) return c.json({ message: `${notFoundLabel} non trouvé` }, 404);
      return c.json(rowToJson(item));
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  });

  return router;
}
