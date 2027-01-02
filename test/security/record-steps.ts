/** Preloaded into a server to have it write every step a request takes to stderr, and "NEXT" when the step left it to the next. */
Bun.plugin({
  name: "record-steps",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]server[\\/]pipeline\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const chosen = ".map(([, step]) => step);";
      if (!source.includes(chosen)) throw new Error("stepsInUse() changed. Update this file.");
      const recorded = `.map(([, step]: any) => (...args: any[]) => {
        process.stderr.write("STEP " + step.name + "\\n");
        const answer = step(...args);
        if (!answer) process.stderr.write("NEXT\\n");
        return answer;
      }) as any;`;
      return { contents: source.replace(chosen, recorded), loader: "ts" };
    });
  },
});
