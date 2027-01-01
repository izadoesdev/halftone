import type { CspHashes } from "../core/constants";
import { IMAGE_LAYOUT_HASH, TRANSITIONS_HASH } from "../render/head";
import type { CompiledCsp } from "../site/load";

export const generateNonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");

function formatDirective(
  name: string,
  srcs: readonly string[],
  nonceToken: string | undefined,
  scriptHashes?: readonly string[],
  styleHashes?: readonly string[],
): string {
  if (!srcs.length) return name;
  const out: string[] = [];
  const lower = name.toLowerCase();
  const hashes =
    lower === "script-src" || lower === "script-src-elem"
      ? scriptHashes
      : lower === "style-src" || lower === "style-src-elem"
        ? styleHashes
        : undefined;
  for (const s of srcs) {
    if (s !== "'nonce'") {
      out.push(s);
      continue;
    }
    if (nonceToken) {
      out.push(nonceToken);
      // A soft navigation from this page parses static pages, whose own styles carry no nonce.
      if (lower === "style-src" || lower === "style-src-elem") out.push(TRANSITIONS_HASH, IMAGE_LAYOUT_HASH);
    }
    // Beside a nonce for the part of a page that everybody gets, which can't have the nonce of one answer.
    for (const h of hashes ?? []) if (!out.includes(h)) out.push(h);
  }
  return out.length ? `${name} ${out.join(" ")}` : `${name} 'none'`;
}

export function formatCspPolicy(compiled: CompiledCsp, nonce?: string, hashes?: CspHashes): string {
  const token = nonce ? `'nonce-${nonce}'` : undefined;
  return compiled.entries
    .map(([name, srcs]) => formatDirective(name, srcs, token, hashes?.script, hashes?.style))
    .join("; ");
}
