/**
 * Bun preloads the other files of an import first, and reads `document` for that. Page content can hold an element named
 * "querySelector", and then the import itself never starts. Bun preloads once, so the second try only imports.
 */
export function startImport<T>(load: () => Promise<T>): Promise<T> {
  try {
    return load();
  } catch {
    return load();
  }
}
