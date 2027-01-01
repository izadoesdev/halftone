import { getAuth } from "../auth";

export async function GET(request: Request) {
  const auth = await getAuth();
  const { headers, response: session } = await auth.api.getSession({ headers: request.headers, returnHeaders: true });
  if (!session) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  headers.set("Cache-Control", "private, no-store");
  return Response.json({ user: { id: session.user.id, email: session.user.email, name: session.user.name } }, { headers });
}
