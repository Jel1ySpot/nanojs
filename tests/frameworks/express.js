import express from "express";

const app = express();
app.use(express.json());
app.get("/hello/:id", (req, res) => res.json({ id: req.params.id, q: req.query.q }));
app.post("/echo", (req, res) => res.json(req.body));
const server = app.listen(0, "127.0.0.1", () => console.log("READY", server.address().port));
