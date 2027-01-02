let find: typeof import("node:net").isIP | undefined;

/** 4 or 6 for an address of that kind, else 0. Node's module is loaded at the first use, so a server starts without it. */
export const isIP = (text: string): number => (find ??= process.getBuiltinModule("node:net").isIP)(text);
