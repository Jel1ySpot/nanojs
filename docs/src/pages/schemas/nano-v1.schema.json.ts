import schema from "../../../../njx/schemas/nano-v1.schema.json";

export function GET() {
  return Response.json(schema);
}
