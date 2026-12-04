import { Hono } from "hono";

// Router d'exemple : montre le pattern a suivre pour porter un domaine fonctionnel
// (controller Express) vers un router Hono. 1 fichier router par domaine.
const exampleRouter = new Hono();

exampleRouter.get("/", (c) => {
  return c.json({ message: "Liste d'exemples (GET /api/example)" });
});

exampleRouter.get("/:id", (c) => {
  const id = c.req.param("id");
  return c.json({ message: `Exemple ${id} (GET /api/example/:id)` });
});

exampleRouter.post("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json({ message: "Exemple cree (POST /api/example)", data: body }, 201);
});

export { exampleRouter };
