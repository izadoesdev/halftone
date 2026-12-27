/**
 * Browser WebAuthn Level 3 client for Bloodjet (`bloodjet/passkey/client`).
 * Works with any standard WebAuthn server (including Better Auth `@better-auth/passkey`).
 * Uses native `PublicKeyCredential` JSON helpers when available, with a compact fallback.
 */

export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: "public-key";
  authenticatorAttachment?: string;
  clientExtensionResults: Record<string, unknown>;
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
}

export interface AuthenticationResponseJSON {
  id: string;
  rawId: string;
  type: "public-key";
  authenticatorAttachment?: string;
  clientExtensionResults: Record<string, unknown>;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

type PKCStatic = typeof PublicKeyCredential & {
  parseCreationOptionsFromJSON?(json: unknown): PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?(json: unknown): PublicKeyCredentialRequestOptions;
  isConditionalMediationAvailable?(): Promise<boolean>;
  signalUnknownCredential?(opts: { rpId: string; credentialId: string }): Promise<void>;
  signalAllAcceptedCredentials?(opts: {
    rpId: string;
    userId: string;
    allAcceptedCredentialIds: string[];
  }): Promise<void>;
  signalCurrentUserDetails?(opts: { rpId: string; userId: string; name: string; displayName: string }): Promise<void>;
};

let activeAbort: AbortController | null = null;

function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4)),
    (ch) => ch.charCodeAt(0),
  );
}

function toBase64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function startController(external?: AbortSignal) {
  // Abort any pending conditional autofill call so a modal prompt never collides with it.
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onAbort = () => controller.abort(external?.reason);
  if (external)
    external.aborted ? controller.abort(external.reason) : external.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup() {
      external?.removeEventListener("abort", onAbort);
      if (activeAbort === controller) activeAbort = null;
    },
  };
}

async function sendSignal(
  method: "signalUnknownCredential" | "signalAllAcceptedCredentials" | "signalCurrentUserDetails",
  payload: Record<string, unknown>,
): Promise<void> {
  const fn = supportsPasskeys() ? (PublicKeyCredential as PKCStatic)[method] : undefined;
  if (typeof fn === "function") {
    try {
      await (fn as (arg: unknown) => Promise<void>).call(PublicKeyCredential, payload);
    } catch {
      // Progressive enhancement: ignore provider rejections.
    }
  }
}

/** True when WebAuthn exists. Does not require a platform authenticator so cross-device/USB keys work. */
export function supportsPasskeys(): boolean {
  return typeof PublicKeyCredential !== "undefined" && !!navigator.credentials;
}

/** True when the browser supports passkey autofill (`mediation: "conditional"`). */
export async function supportsAutofill(): Promise<boolean> {
  if (!supportsPasskeys()) return false;
  const fn = (PublicKeyCredential as PKCStatic).isConditionalMediationAvailable;
  return typeof fn === "function" ? !!(await fn.call(PublicKeyCredential)) : false;
}

/** Cancel any in-flight passkey registration, authentication, or autofill ceremony. */
export function abortPasskey(): void {
  activeAbort?.abort();
  activeAbort = null;
}

const ERROR_COPY: Record<string, string> = {
  NotAllowedError: "Passkey prompt was cancelled or timed out.",
  AbortError: "Passkey prompt was cancelled.",
  InvalidStateError: "This passkey is already registered on this device.",
  SecurityError: "Passkeys require HTTPS (or localhost) with a matching domain.",
};

/** Map WebAuthn browser errors (cancel, duplicate passkey, bad origin) to clear user-facing copy. */
export function passkeyErrorMessage(error: unknown): string {
  if (error instanceof Error) return ERROR_COPY[error.name] ?? (error.message || "Passkey operation failed.");
  return "Passkey operation failed.";
}

/** Run `navigator.credentials.create()` from server creation options JSON and return JSON for verification. */
export async function registerPasskey(
  optionsJSON: Record<string, unknown>,
  opts?: { signal?: AbortSignal },
): Promise<RegistrationResponseJSON> {
  if (!supportsPasskeys()) throw new Error("Passkeys are not supported in this browser.");
  const PKC = PublicKeyCredential as PKCStatic;
  const raw = optionsJSON as Record<string, any>;
  const publicKey = (
    PKC.parseCreationOptionsFromJSON
      ? PKC.parseCreationOptionsFromJSON(optionsJSON)
      : {
          ...raw,
          challenge: fromBase64Url(raw.challenge),
          user: { ...raw.user, id: fromBase64Url(raw.user.id) },
          ...(raw.excludeCredentials
            ? { excludeCredentials: raw.excludeCredentials.map((c: any) => ({ ...c, id: fromBase64Url(c.id) })) }
            : {}),
        }
  ) as PublicKeyCredentialCreationOptions;

  const { controller, cleanup } = startController(opts?.signal);
  try {
    const cred = (await navigator.credentials.create({ publicKey, signal: controller.signal })) as any;
    if (!cred) throw new Error("Passkey registration returned no credential.");
    if (typeof cred.toJSON === "function") return cred.toJSON();
    const r = cred.response;
    return {
      id: cred.id,
      rawId: toBase64Url(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment,
      clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
      response: {
        clientDataJSON: toBase64Url(r.clientDataJSON),
        attestationObject: toBase64Url(r.attestationObject),
        transports: r.getTransports?.() ?? [],
      },
    };
  } finally {
    cleanup();
  }
}

/** Run `navigator.credentials.get()` from server request options JSON (modal or `autofill: true`). */
export async function authenticatePasskey(
  optionsJSON: Record<string, unknown>,
  opts?: { autofill?: boolean; signal?: AbortSignal },
): Promise<AuthenticationResponseJSON> {
  if (!supportsPasskeys()) throw new Error("Passkeys are not supported in this browser.");
  const PKC = PublicKeyCredential as PKCStatic;
  const raw = optionsJSON as Record<string, any>;
  const publicKey = (
    PKC.parseRequestOptionsFromJSON
      ? PKC.parseRequestOptionsFromJSON(optionsJSON)
      : {
          ...raw,
          challenge: fromBase64Url(raw.challenge),
          ...(raw.allowCredentials
            ? { allowCredentials: raw.allowCredentials.map((c: any) => ({ ...c, id: fromBase64Url(c.id) })) }
            : {}),
        }
  ) as PublicKeyCredentialRequestOptions;

  const { controller, cleanup } = startController(opts?.signal);
  try {
    const cred = (await navigator.credentials.get({
      publicKey,
      mediation: opts?.autofill ? "conditional" : undefined,
      signal: controller.signal,
    })) as any;
    if (!cred) throw new Error("Passkey sign-in returned no credential.");
    if (typeof cred.toJSON === "function") return cred.toJSON();
    const r = cred.response;
    return {
      id: cred.id,
      rawId: toBase64Url(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment,
      clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
      response: {
        clientDataJSON: toBase64Url(r.clientDataJSON),
        authenticatorData: toBase64Url(r.authenticatorData),
        signature: toBase64Url(r.signature),
        userHandle: r.userHandle ? toBase64Url(r.userHandle) : null,
      },
    };
  } finally {
    cleanup();
  }
}

/** Signal an orphaned or unknown credential (unauthenticated 404 or failed registration verify). */
export const signalRemovedPasskey = (rpId: string, credentialId: string) =>
  sendSignal("signalUnknownCredential", { rpId, credentialId });

/** Sync all valid credential IDs for the signed-in user after login or passkey deletion. */
export const signalAcceptedPasskeys = (rpId: string, userId: string, credentialIds: string[]) =>
  sendSignal("signalAllAcceptedCredentials", { rpId, userId, allAcceptedCredentialIds: credentialIds });

/** Sync updated username/displayName to the user's passkey provider. */
export const signalPasskeyUser = (rpId: string, userId: string, name: string, displayName = name) =>
  sendSignal("signalCurrentUserDetails", { rpId, userId, name, displayName });
