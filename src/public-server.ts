type RegHref = BloodjetRegistry extends { href: infer H extends string } ? H : string;

/** Drop the shared copies of a page, for every query string, so the next visit renders it again. */
export async function revalidate(path: RegHref): Promise<void> {
  return (await import("./live")).revalidate(path);
}
