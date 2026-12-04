import { Hono } from "hono";
import { createSlugCrudRouter } from "./slugCrud.helper.js";

// Port de routes/cms/programmes.js + controllers/cms/makeSlugCrud.js
// (Express/Mongoose) vers Hono/D1. Table : cms_programmes (migration 0010).
// CRUD admin réservé ADMIN+EDITOR, lecture publique (liste + détail par slug)
// restreinte aux éléments status = 'PUBLISHED'.

const programmeRouter = createSlugCrudRouter({
  Hono,
  table: "cms_programmes",
  notFoundLabel: "Programme",
  extraColumns: [{ column: "title", field: "title", json: false }],
});

export { programmeRouter };
