import { Hono } from "hono";
import { createSpaceRouter } from "./spaceCrud.helper.js";

// Port de routes/gestionamp/institutionRoutes.js + controllers/gestionamp/
// makeSpaceCrud.js (Express) vers Hono/D1. Table : gestionamp_institutions
// (migration 0005). Rattachements vérifiés via gestionamp_users.institution_
// specialisee_id (garanti en prod) et gestionamp_activities.institution_
// specialisee_id (table livrée en parallèle par un autre agent — voir
// spaceCrud.helper.js#getUsage). Toutes les routes sont ADMIN uniquement.

const institutionRouter = createSpaceRouter({
  Hono,
  table: "gestionamp_institutions",
  fkColumn: "institution_specialisee_id",
  fieldColumn: "domaine",
  notFoundLabel: "Institution Spécialisée",
});

export { institutionRouter };
