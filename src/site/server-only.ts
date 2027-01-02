// A file that has `import "bloodjet/server-only"` can't get into a browser bundle: the build refuses this import there
// (`client-files.ts`). The check below is for a bundle that something else made.
export {};

if ((process as { browser?: boolean }).browser || (typeof window !== "undefined" && typeof Bun === "undefined")) {
  throw new Error("Server-only in browser");
}
