import { redirect, type Context, type Site } from "bloodjet";
import Counter from "./counter";

export function starter(base = "", logo = "./mark.svg"): Site {
  return {
    style: "style.css",
    meta: {
      title: { default: "Bloodjet Site", template: "%s · Bloodjet Site" },
      description: "Static HTML by default, hydrating only interactive islands.",
      icons: { icon: { url: logo, type: "image/svg+xml" } },
    },
    prefetch: true,
    viewTransitions: true,
    layout: ({ path, children }) => (
      <main>
        <nav>
          <img src={logo} width="38" height="30" alt="Bloodjet" />
          <a href={base + "/"} aria-current={path === base + "/" ? "page" : undefined}>
            Home
          </a>
          <a href={base + "/about/"} aria-current={path === base + "/about/" ? "page" : undefined}>
            About
          </a>
          <a
            href={base + "/hello/world/"}
            aria-current={path.startsWith(base + "/hello/") ? "page" : undefined}
          >
            Live
          </a>
        </nav>
        {children}
      </main>
    ),
    pages: [
      {
        path: base + "/",
        meta: {
          title: { absolute: "Bloodjet Site" },
          description: "Static HTML by default, hydrating only the interactive counter.",
        },
        body: (
          <>
            <h1>Hello from Bloodjet</h1>
            <p>
              Open <code>site.tsx</code> and change this heading. Save the file to see your edit here.
            </p>
            <section>
              <Counter start={0} />
              <p>
                Click twice, then edit <code>counter.tsx</code>. Only this button needs JavaScript.
              </p>
            </section>
            <p>
              Next, try a <a href={base + "/about/"}>static page</a> or a{" "}
              <a href={base + "/hello/world/"}>server form</a>.
            </p>
          </>
        ),
      },
      {
        path: base + "/about/",
        meta: {
          title: "About",
          description: "A zero-JavaScript static page built with Bloodjet.",
        },
        body: (
          <>
            <h1>About</h1>
            <p>
              This page ships zero JavaScript. Run <code>bun run build</code> and look for the About route in
              the size report.
            </p>
            <a href={base + "/hello/world/"}>Try a server form →</a>
          </>
        ),
      },
      {
        path: base + "/hello/[name]/",
        meta: { title: "Hello" },
        render: (_, { params, result }: Context<"name", string>) => ({
          meta: { title: "Hello " + params.name },
          status: result ? 422 : 200,
          body: (
            <>
              <h1>Hello {params.name}</h1>
              <p>The name in the address comes from your form. The server checks it on every submission.</p>
              <form method="post">
                <label htmlFor="name">Your name</label>
                <input
                  id="name"
                  name="name"
                  autoComplete="given-name"
                  aria-invalid={!!result}
                  aria-describedby={result ? "problem" : undefined}
                />
                <button>Say hello</button>
              </form>
              {result && (
                <p id="problem" role="alert">
                  {result}
                </p>
              )}
            </>
          ),
        }),
        async action(request) {
          const name = String((await request.formData()).get("name") ?? "").trim();
          return name ? redirect(base + "/hello/" + encodeURIComponent(name) + "/") : "Enter a name first.";
        },
      },
      {
        path: base + "/404",
        meta: { title: "Page not found" },
        body: (
          <>
            <h1>Page not found</h1>
            <a href={base + "/"}>Back home</a>
          </>
        ),
      },
      {
        path: base + "/500",
        meta: { title: { absolute: "Server error · Bloodjet" } },
        body: (
          <>
            <h1>Server error</h1>
            <p>Try again in a moment.</p>
            <a href={base + "/"}>Back home</a>
          </>
        ),
      },
    ],
  };
}

export default starter();
