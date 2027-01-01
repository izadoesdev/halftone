/** Preloaded into a server to have it read the headers of every page, also of those it knows it wrote itself. */
Bun.plugin({
  name: "read-all-headers",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]core[\\/]http-utils\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const known = "=> ownHeaders.delete(res);";
      if (!source.includes(known)) throw new Error("takeOwnHeaders() changed. Update this file.");
      return { contents: source.replace(known, "=> ownHeaders.delete(res) && false;"), loader: "ts" };
    });
  },
});
