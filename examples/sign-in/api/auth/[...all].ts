import { getAuth, loginLimit } from "../../auth";

export const GET = async (request: Request) => (await getAuth()).handler(request);
export const POST = async (request: Request) => (await loginLimit(request)) ?? (await getAuth()).handler(request);
