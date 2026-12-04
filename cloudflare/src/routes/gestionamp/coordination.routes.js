import { Hono } from "hono";
import { createSpaceRouter } from "./spaceCrud.helper.js";

// Port de routes/gestionamp/coordinationRoutes.js + controllers/gestionamp/
// makeSpaceCrud.js (Express) vers Hono/D1. Table : gestionamp_coordinations
// (migration 0005). Rattachements vérifiés via gestionamp_users.coordination_
// communale_id (garanti en prod) et gestionamp_activities.coordination_
// communale_id (table livrée en parallèle par un autre agent — voir
// spaceCrud.helper.js#getUsage). Toutes les routes sont ADMIN uniquement.

const coordinationRouter = createSpaceRouter({
  Hono,
  table: "gestionamp_coordinations",
  fkColumn: "coordination_communale_id",
  fieldColumn: "commune",
  notFoundLabel: "Coordination Communale",
});

export { coordinationRouter };
