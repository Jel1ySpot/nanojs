import Fastify from "fastify";

const app = Fastify();
app.get("/hello/:id", async (req) => ({ id: req.params.id, q: req.query.q }));
const schema = {
    body: { type: "object", required: ["message"], properties: { message: { type: "string" } } },
};
app.post("/echo", { schema }, async (req) => req.body);
app.listen({ host: "127.0.0.1", port: 0 }).then(() =>
    console.log("READY", app.server.address().port)
);
