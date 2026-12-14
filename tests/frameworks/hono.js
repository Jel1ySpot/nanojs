import { Hono } from "hono";
import { serve } from "@hono/node-server";

const app = new Hono();
app.onError((error, c) => {
    if (error instanceof SyntaxError) return c.text("Invalid JSON", 400);
    throw error;
});
app.get("/hello/:id", (c) => c.json({ id: c.req.param("id"), q: c.req.query("q") }));
app.post("/echo", async (c) => c.json(await c.req.json()));
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) =>
    console.log("READY", port)
);
