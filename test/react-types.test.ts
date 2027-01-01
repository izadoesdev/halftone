import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compile } from "../src/build/build";
import { init } from "../src/build/init";
import { rmSafe, typeCheck } from "./_platform";

const repoRoot = resolve(import.meta.dir, "..").replaceAll("\\", "/");

describe("React-compatible TypeScript types (shadcn/ui, Radix, SVGProps, ChangeEvent, type-only value imports)", () => {
  test("unmodified shadcn/ui and React components pass bun check with 0 errors and compile cleanly", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".react-types-"));
    try {
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
      symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
      symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rt-test", private: true, type: "module" }));
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ESNext",
              module: "Preserve",
              moduleResolution: "bundler",
              jsx: "react-jsx",
              jsxImportSource: "preact",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
              types: ["bun"],
              paths: {
                react: ["./node_modules/bloodjet/src/react-compat.d.ts"],
                "react-dom": ["./node_modules/preact/compat/"],
                "react-dom/*": ["./node_modules/preact/compat/*"],
                "react/jsx-runtime": ["./node_modules/bloodjet/src/jsx-runtime.d.ts"],
                "preact/jsx-runtime": ["./node_modules/bloodjet/src/jsx-runtime.d.ts"],
              },
            },
            include: ["*.ts", "*.tsx"],
          },
          null,
          2,
        ),
      );

      writeFileSync(
        join(dir, "utils.ts"),
        `export type ClassValue = string | number | boolean | null | undefined | ClassValue[] | Record<string, boolean | null | undefined>;
export function cn(...inputs: ClassValue[]): string { return inputs.filter(Boolean).join(" "); }
export type VariantProps<T extends (...args: never[]) => unknown> = Omit<NonNullable<Parameters<T>[0]>, "class" | "className">;
export function cva(base: string) {
  return (props?: { variant?: "default" | "outline"; size?: "sm" | "lg"; className?: ClassValue }) =>
    base + " " + String(props?.className ?? "");
}
`,
      );

      // Value-syntax type import (without `type` keyword) in a server component must not crash SSR!
      writeFileSync(
        join(dir, "server-card.tsx"),
        `import { ReactNode } from "react";
export function ServerShell({ children }: { children: ReactNode }) {
  return <section className="shell">{children}</section>;
}
`,
      );

      // Unmodified shadcn/ui Button
      writeFileSync(
        join(dir, "button.tsx"),
        `import * as React from "react";
import { cn, cva, type VariantProps } from "./utils";
const buttonVariants = cva("inline-flex");
export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />
  ),
);
Button.displayName = "Button";
`,
      );

      // Unmodified shadcn/ui Input, Textarea, Card, CardTitle (<h3> + HTMLHeadingElement), Img, Link, Select, SVGProps, Radix ElementRef/ComponentPropsWithoutRef, React events, RefCallback, JSXElementConstructor
      writeFileSync(
        join(dir, "components.tsx"),
        `"use client";
import * as React from "react";
import {
  useState,
  useRef,
  type ChangeEvent,
  type FormEvent,
  type MouseEvent,
  type KeyboardEvent,
  type SVGProps,
  type ReactNode,
  type RefCallback,
  type JSXElementConstructor,
} from "react";
import { cn } from "./utils";
import { Button } from "./button";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {}
export const Input = React.forwardRef<HTMLInputElement, InputProps>(({ className, type, ...props }, ref) => (
  <input type={type} className={cn("flex h-10", className)} ref={ref} {...props} />
));

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => <textarea className={cn("flex", className)} ref={ref} {...props} />,
);

export const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("rounded-lg", className)} {...props} />,
);
export const CardTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => <h3 ref={ref} className={cn("font-semibold", className)} {...props} />,
);

export const Img = ({ className, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) => (
  <img className={cn("rounded", className)} {...props} />
);
export const AsLink = (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />;
export const Select = (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />;
export const Icon = (props: SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" {...props}><path d="M0 0h24v24H0z" /></svg>
);
export const IconDefault = (props: React.SVGProps) => <svg viewBox="0 0 24 24" {...props} />;
export const Heading = (props: React.HeadingHTMLAttributes<HTMLHeadingElement>) => <h2 {...props} />;

const PrimRoot = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<"div">>((props, ref) => (
  <div ref={ref} {...props} />
));
export const Wrapped = React.forwardRef<
  React.ElementRef<typeof PrimRoot>,
  React.ComponentPropsWithoutRef<typeof PrimRoot>
>(({ className, ...props }, ref) => <PrimRoot ref={ref} className={cn("p-2", className)} {...props} />);

export type DivProps = React.ComponentProps<"div">;
export type CtorCheck = JSXElementConstructor<{ label: string }>;

export default function FormDemo({
  children,
  heading,
}: {
  children?: ReactNode;
  heading?: React.ReactElement;
}): React.JSX.Element {
  const [val, setVal] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  const cbRef: RefCallback<HTMLDivElement> = (_node) => {};
  const onChange = (e: ChangeEvent<HTMLInputElement>) => setVal(e.target.value);
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    ref.current?.focus();
  };
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    void e.currentTarget.name;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") void val;
  };
  const items: ReactNode = [<span key="1">a</span>, <span key="2">b</span>];
  return (
    <form onSubmit={onSubmit}>
      {heading}
      <div ref={cbRef}>
        <Input ref={ref} value={val} onChange={onChange} onKeyDown={onKeyDown} placeholder="Name" />
        <input value={val} onChange={onChange} />
        <Textarea rows={3} />
        <Card><CardTitle>Hi</CardTitle><Wrapped>W</Wrapped>{children}{items}</Card>
        <Img src="/a.png" alt="a" width={100} height={100} />
        <Icon className="w-4 h-4" />
        <IconDefault className="w-4 h-4" />
        <Heading>H</Heading>
        <AsLink href="/x">X</AsLink>
        <Select><option value="1">1</option></Select>
        <Button variant="outline" size="sm" type="button" onClick={onClick}>Go</Button>
      </div>
    </form>
  );
}
`,
      );

      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "bloodjet";
import FormDemo from "./components";
import { ServerShell } from "./server-card";
export default {
  origin: "https://example.com",
  meta: { title: "Types", description: "Types" },
  pages: [{
    path: "/",
    meta: { title: "Types", description: "Types" },
    body: <main><h1>Types</h1><ServerShell><FormDemo /></ServerShell></main>,
  }],
} satisfies Site;
`,
      );

      const tc = typeCheck(dir, "--no-script");
      expect(tc.exitCode, tc.stdout.toString() + tc.stderr.toString()).toBe(0);

      const files = await compile(dir);
      const html = await files.get("/index.html")!.text();
      expect(html).toContain('placeholder="Name"');
      expect(html).toContain('<section class="shell">');
      expect(html).toContain("<!--$i:");
    } finally {
      await rmSafe(dir);
    }
  });

  test("bloodjet init writes React-compatible tsconfig paths that pass bun check", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".react-init-"));
    try {
      await init(dir);
      const tsconfig = JSON.parse(await Bun.file(join(dir, "tsconfig.json")).text());
      expect(tsconfig.compilerOptions.paths.react).toEqual(["./node_modules/bloodjet/src/react-compat.d.ts"]);
      expect(tsconfig.compilerOptions.paths["preact/jsx-runtime"]).toEqual([
        "./node_modules/bloodjet/src/jsx-runtime.d.ts",
      ]);
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
      symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
      symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
      const tc = typeCheck(dir, "--no-script");
      expect(tc.exitCode, tc.stdout.toString() + tc.stderr.toString()).toBe(0);
    } finally {
      await rmSafe(dir);
    }
  });

  test("literal and dynamic <input type=...> (email, password, search, non-const object field, string prop) pass both bun check and bloodjet check", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".react-input-type-"));
    try {
      await init(dir);
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
      symlinkSync(join(repoRoot, "node_modules/@types"), join(dir, "node_modules/@types"));
      symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));

      writeFileSync(
        join(dir, "fields.tsx"),
        `import * as React from "react";
const FIELDS = [
  { name: "email", type: "email" },
  { name: "pw", type: "password" },
  { name: "q", type: "search" },
];
export function DynamicField({ type }: { type: string }) {
  return <input type={type} />;
}
export function TypedInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} />;
}
export function FormFields() {
  const dyn: string = "email";
  return (
    <form>
      <input type="email" name="a" />
      <input type="password" name="b" />
      <input type="search" name="c" />
      <input type={dyn} name="d" />
      <DynamicField type="tel" />
      <TypedInput type={dyn} />
      {FIELDS.map((f) => <input key={f.name} type={f.type} name={f.name} />)}
    </form>
  );
}
`,
      );
      writeFileSync(
        join(dir, "site.tsx"),
        `import type { Site } from "bloodjet";
import { FormFields } from "./fields";
export default {
  origin: "https://example.com",
  meta: { title: "Inputs", description: "Input type test" },
  pages: [{ path: "/", meta: { title: "Inputs", description: "Input type test" }, body: <main><h1>Inputs</h1><FormFields /></main> }],
} satisfies Site;
`,
      );

      // 1. bun check passes with 0 errors
      const tc = typeCheck(dir, "--no-script");
      expect(tc.exitCode, tc.stdout.toString() + tc.stderr.toString()).toBe(0);

      // 2. bloodjet build + bloodjet check pass with 0 errors
      const cli = join(repoRoot, "src/cli.ts");
      const b = Bun.spawnSync([process.execPath, cli, "build", dir], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(b.exitCode, b.stderr.toString() + b.stdout.toString()).toBe(0);
      const ck = Bun.spawnSync([process.execPath, cli, "check", dir], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(ck.exitCode, ck.stderr.toString() + ck.stdout.toString()).toBe(0);
    } finally {
      await rmSafe(dir);
    }
  });

  test("Radix/shadcn ComponentPropsWithoutRef and ComponentPropsWithRef preserve className, children, and ref (even under skipLibCheck: false)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-radix-props-"));
    try {
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      symlinkSync(join(repoRoot, "node_modules/preact"), join(dir, "node_modules/preact"));
      symlinkSync(repoRoot, join(dir, "node_modules/bloodjet"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "radix-props-test", private: true, type: "module" }),
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ESNext",
            module: "ESNext",
            moduleResolution: "bundler",
            jsx: "react-jsx",
            jsxImportSource: "preact",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            paths: {
              react: ["./node_modules/bloodjet/src/react-compat.d.ts"],
              "react-dom": ["./node_modules/preact/compat/src/index.d.ts"],
              "preact/jsx-runtime": ["./node_modules/bloodjet/src/jsx-runtime.d.ts"],
            },
          },
        }),
      );
      // Mirror Radix @radix-ui/react-primitive + @radix-ui/react-accordion / avatar / dialog declarations.
      writeFileSync(
        join(dir, "radix-sim.d.ts"),
        `import * as React from "react";
type PrimitivePropsWithRef<E extends React.ElementType> = React.ComponentPropsWithRef<E> & { asChild?: boolean };
interface PrimitiveForwardRefComponent<E extends React.ElementType>
  extends React.ForwardRefExoticComponent<PrimitivePropsWithRef<E>> {}
export declare const Primitive: {
  div: PrimitiveForwardRefComponent<"div">;
  span: PrimitiveForwardRefComponent<"span">;
  button: PrimitiveForwardRefComponent<"button">;
};
export interface AccordionItemProps extends Omit<React.ComponentPropsWithoutRef<typeof Primitive.div>, "value"> {
  value: string;
  disabled?: boolean;
}
export declare const AccordionItem: React.ForwardRefExoticComponent<
  AccordionItemProps & React.RefAttributes<HTMLDivElement>
>;
export interface AvatarProps extends React.ComponentPropsWithoutRef<typeof Primitive.span> {}
export declare const AvatarRoot: React.ForwardRefExoticComponent<
  AvatarProps & React.RefAttributes<HTMLSpanElement>
>;
`,
      );
      writeFileSync(
        join(dir, "wrappers.tsx"),
        `import * as React from "react";
import { AccordionItem as RadixAccordionItem, AvatarRoot, Primitive } from "./radix-sim";

// Exact shadcn/ui wrapper patterns: destructure className & children from ComponentPropsWithoutRef<typeof RadixPrimitive>
export const AccordionItem = React.forwardRef<
  React.ElementRef<typeof RadixAccordionItem>,
  React.ComponentPropsWithoutRef<typeof RadixAccordionItem>
>(({ className, children, ...props }, ref) => {
  const cls: string | undefined = className;
  const kids: React.ReactNode = children;
  return (
    <RadixAccordionItem ref={ref} className={cls} {...props}>
      {kids}
    </RadixAccordionItem>
  );
});

export const Avatar = React.forwardRef<
  React.ElementRef<typeof AvatarRoot>,
  React.ComponentPropsWithoutRef<typeof AvatarRoot>
>(({ className, children, ...props }, ref) => (
  <AvatarRoot ref={ref} className={className} {...props}>
    {children}
  </AvatarRoot>
));

// ComponentPropsWithRef also preserves className, children, and ref
export type DivWithRef = React.ComponentPropsWithRef<typeof Primitive.div>;
export function CheckWithRef(props: DivWithRef) {
  const cls: string | undefined = props.className;
  const kids: React.ReactNode = props.children;
  return <div className={cls}>{kids}</div>;
}
`,
      );

      // 1. bun check passes with 0 errors
      const tc = typeCheck(dir, "--no-script");
      expect(tc.exitCode, tc.stdout.toString() + tc.stderr.toString()).toBe(0);

      // 2. Even with skipLibCheck: false, react-compat.d.ts and jsx-runtime.d.ts emit 0 errors
      const strictCfg = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
      strictCfg.compilerOptions.skipLibCheck = false;
      writeFileSync(join(dir, "tsconfig.strict.json"), JSON.stringify(strictCfg));
      const strict = typeCheck(dir, "--no-script", "-p", "tsconfig.strict.json");
      const strictOut = strict.stdout.toString() + strict.stderr.toString();
      expect(strictOut).not.toMatch(/react-compat\.d\.ts|jsx-runtime\.d\.ts/);
    } finally {
      await rmSafe(dir);
    }
  });
});
