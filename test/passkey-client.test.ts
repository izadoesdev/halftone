import { afterEach, describe, expect, test } from "bun:test";
import {
  abortPasskey,
  authenticatePasskey,
  passkeyErrorMessage,
  registerPasskey,
  signalAcceptedPasskeys,
  signalPasskeyUser,
  signalRemovedPasskey,
  supportsAutofill,
  supportsPasskeys,
} from "../src/batteries/passkey.client";

const origPKC = (globalThis as any).PublicKeyCredential;
const origNav = (globalThis as any).navigator;

afterEach(() => {
  abortPasskey();
  if (origPKC === undefined) delete (globalThis as any).PublicKeyCredential;
  else (globalThis as any).PublicKeyCredential = origPKC;
  if (origNav === undefined) delete (globalThis as any).navigator;
  else Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true, writable: true });
});

function setEnv(pkc: any, creds: any) {
  (globalThis as any).PublicKeyCredential = pkc;
  Object.defineProperty(globalThis, "navigator", { value: { credentials: creds }, configurable: true, writable: true });
}

describe("bloodjet/passkey/client", () => {
  test("feature detection and friendly error messages", async () => {
    delete (globalThis as any).PublicKeyCredential;
    expect(supportsPasskeys()).toBe(false);
    expect(await supportsAutofill()).toBe(false);

    setEnv({ isConditionalMediationAvailable: async () => true }, {});
    expect(supportsPasskeys()).toBe(true);
    expect(await supportsAutofill()).toBe(true);

    expect(passkeyErrorMessage(new DOMException("x", "NotAllowedError"))).toContain("cancelled");
    expect(passkeyErrorMessage(new DOMException("x", "AbortError"))).toContain("cancelled");
    expect(passkeyErrorMessage(new DOMException("x", "InvalidStateError"))).toContain("already registered");
    expect(passkeyErrorMessage(new DOMException("x", "SecurityError"))).toContain("HTTPS");
  });

  test("registerPasskey & authenticatePasskey work with fallback base64url serializer and native JSON helpers", async () => {
    const rawId = new Uint8Array([1, 2, 3, 4]).buffer;
    const cd = new Uint8Array([5, 6]).buffer;
    const att = new Uint8Array([7, 8]).buffer;
    const ad = new Uint8Array([9, 10]).buffer;
    const sig = new Uint8Array([11, 12]).buffer;
    const uh = new Uint8Array([13, 14]).buffer;

    let seenCreate: any, seenGet: any;
    setEnv(
      {},
      {
        create: async (arg: any) => {
          seenCreate = arg;
          return {
            id: "AQIDBA",
            rawId,
            type: "public-key",
            authenticatorAttachment: "platform",
            getClientExtensionResults: () => ({}),
            response: { clientDataJSON: cd, attestationObject: att, getTransports: () => ["internal"] },
          };
        },
        get: async (arg: any) => {
          seenGet = arg;
          return {
            id: "AQIDBA",
            rawId,
            type: "public-key",
            getClientExtensionResults: () => ({}),
            response: { clientDataJSON: cd, authenticatorData: ad, signature: sig, userHandle: uh },
          };
        },
      },
    );

    const reg = await registerPasskey({
      challenge: "AQID",
      rp: { id: "example.com", name: "Acme" },
      user: { id: "BAUG", name: "ada", displayName: "Ada" },
      excludeCredentials: [{ type: "public-key", id: "Bwg" }],
    });
    expect(seenCreate.publicKey.challenge).toBeInstanceOf(Uint8Array);
    expect([...seenCreate.publicKey.challenge]).toEqual([1, 2, 3]);
    expect([...seenCreate.publicKey.user.id]).toEqual([4, 5, 6]);
    expect([...seenCreate.publicKey.excludeCredentials[0].id]).toEqual([7, 8]);
    expect(reg.id).toBe("AQIDBA");
    expect(reg.response.transports).toEqual(["internal"]);

    const auth = await authenticatePasskey({ challenge: "AQID", rpId: "example.com", allowCredentials: [] });
    expect(seenGet.mediation).toBeUndefined();
    expect(auth.response.userHandle).toBe("DQ4");
  });

  test("modal authenticatePasskey aborts any pending conditional autofill request", async () => {
    const signals: AbortSignal[] = [];
    setEnv(
      {
        parseRequestOptionsFromJSON: (j: any) => j,
      },
      {
        get: ({ signal, mediation }: { signal: AbortSignal; mediation?: string }) => {
          signals.push(signal);
          if (mediation === "conditional") {
            return new Promise((_res, rej) => {
              signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
            });
          }
          return Promise.resolve({
            toJSON: () => ({
              id: "c1",
              rawId: "c1",
              type: "public-key",
              clientExtensionResults: {},
              response: { clientDataJSON: "a", authenticatorData: "b", signature: "c" },
            }),
          });
        },
      },
    );

    const autofillPromise = authenticatePasskey({ challenge: "x" }, { autofill: true }).catch((e) => e.name);
    const modal = await authenticatePasskey({ challenge: "y" });
    expect(modal.id).toBe("c1");
    expect(signals[0]!.aborted).toBe(true);
    expect(await autofillPromise).toBe("AbortError");
  });

  test("WebAuthn Level 3 Signal API helpers forward args and no-op safely when unavailable", async () => {
    const calls: any[] = [];
    setEnv(
      {
        signalUnknownCredential: async (a: any) => calls.push(["unknown", a]),
        signalAllAcceptedCredentials: async (a: any) => calls.push(["all", a]),
        signalCurrentUserDetails: async (a: any) => calls.push(["user", a]),
      },
      {},
    );
    await signalRemovedPasskey("example.com", "cid-1");
    await signalAcceptedPasskeys("example.com", "uh-1", ["cid-2"]);
    await signalPasskeyUser("example.com", "uh-1", "ada@example.com", "Ada");
    expect(calls).toEqual([
      ["unknown", { rpId: "example.com", credentialId: "cid-1" }],
      ["all", { rpId: "example.com", userId: "uh-1", allAcceptedCredentialIds: ["cid-2"] }],
      ["user", { rpId: "example.com", userId: "uh-1", name: "ada@example.com", displayName: "Ada" }],
    ]);

    setEnv({}, {});
    await signalRemovedPasskey("example.com", "cid-1"); // no-op without throwing
  });
});
