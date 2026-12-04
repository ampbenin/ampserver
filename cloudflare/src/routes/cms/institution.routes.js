import { Hono } from "hono";
import { createSlugCrudRouter } from "./slugCrud.helper.js";

// Port de routes/cms/institutions.js + controllers/cms/makeSlugCrud.js
// (Express/Mongoose) vers Hono/D1. Table : cms_institutions (migration 0010).
// CRUD admin réservé ADMIN+EDITOR, lecture publique (liste + détail par slug)
// restreinte aux éléments status = 'PUBLISHED'. `missions` (array côté Mongo)
// est stocké en JSON texte et (dé)sérialisé par le helper.

const institutionRouter = createSlugCrudRouter({
  Hono,
  table: "cms_institutions",
  notFoundLabel: "Institution",
  extraColumns: [
    { column: "name", field: "name", json: false },
    { column: "missions", field: "missions", json: true },
  ],
});

export { institutionRouter };
