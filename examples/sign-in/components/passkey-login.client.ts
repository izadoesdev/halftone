import {
  authenticatePasskey,
  passkeyErrorMessage,
  signalRemovedPasskey,
  supportsAutofill,
  supportsPasskeys,
} from "bloodjet/passkey/client";

export default function mount(root: HTMLElement) {
  const button = root.querySelector<HTMLButtonElement>("[data-passkey-signin]");
  const alertEl = root.querySelector<HTMLElement>("[data-passkey-error]");
  if (!button || !alertEl || !supportsPasskeys()) return;

  const setError = (msg: string) => {
    alertEl.textContent = msg;
    alertEl.hidden = !msg;
  };

  async function run(autofill: boolean) {
    const optRes = await fetch("/api/auth/passkey/generate-authenticate-options");
    if (!optRes.ok) throw new Error("Could not start passkey sign-in.");
    const options = (await optRes.json()) as Record<string, any>;
    const response = await authenticatePasskey(options, { autofill });
    const res = await fetch("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response }),
    });
    if (res.ok) return location.assign("/account/");
    if (res.status === 404) await signalRemovedPasskey(options.rpId, response.id);
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message ?? "Passkey sign-in failed.");
  }

  async function armAutofill() {
    if (!(await supportsAutofill())) return;
    try {
      await run(true);
    } catch {
      // Quietly ignore cancelled/aborted autofill prompts.
    }
  }

  button.hidden = false;
  button.addEventListener("click", async () => {
    setError("");
    button.disabled = true;
    try {
      await run(false);
    } catch (err) {
      setError(passkeyErrorMessage(err));
      void armAutofill();
    } finally {
      button.disabled = false;
    }
  });

  if (root.dataset.autofill !== "off") void armAutofill();
  root.dataset.ready = "1";
}
