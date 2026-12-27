import {
  passkeyErrorMessage,
  registerPasskey,
  signalRemovedPasskey,
  supportsPasskeys,
} from "bloodjet/passkey/client";

interface PasskeyRow {
  id: string;
  name?: string | null;
  credentialID: string;
}

export default function mount(root: HTMLElement) {
  const addBtn = root.querySelector<HTMLButtonElement>("[data-passkey-add]");
  const statusEl = root.querySelector<HTMLElement>("[data-passkey-status]");
  const listEl = root.querySelector<HTMLUListElement>("[data-passkey-list]");
  if (!addBtn || !statusEl || !listEl || !supportsPasskeys()) return;

  let lastRpId = location.hostname;

  function showStatus(message: string) {
    statusEl!.textContent = message;
    statusEl!.hidden = false;
  }

  async function refreshList() {
    const res = await fetch("/api/auth/passkey/list-user-passkeys");
    if (!res.ok) return;
    const rows = (await res.json()) as PasskeyRow[];
    listEl!.textContent = "";
    for (const row of rows) {
      const li = document.createElement("li");
      li.textContent = (row.name || "Passkey") + " ";
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "Remove";
      rm.addEventListener("click", async () => {
        const del = await fetch("/api/auth/passkey/delete-passkey", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: row.id }),
        });
        if (del.ok) {
          await signalRemovedPasskey(lastRpId, row.credentialID);
          showStatus("Passkey removed.");
          await refreshList();
        }
      });
      li.append(rm);
      listEl!.append(li);
    }
  }

  addBtn.hidden = false;
  addBtn.addEventListener("click", async () => {
    addBtn.disabled = true;
    statusEl.hidden = true;
    let rpId = lastRpId;
    let createdId = "";
    try {
      const optRes = await fetch("/api/auth/passkey/generate-register-options");
      if (!optRes.ok) throw new Error("Could not start passkey registration.");
      const options = (await optRes.json()) as Record<string, any>;
      rpId = options.rp?.id ?? rpId;
      lastRpId = rpId;
      const response = await registerPasskey(options);
      createdId = response.id;
      const verRes = await fetch("/api/auth/passkey/verify-registration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response, name: "Device passkey" }),
      });
      if (!verRes.ok) {
        if (createdId) await signalRemovedPasskey(rpId, createdId);
        const body = (await verRes.json().catch(() => null)) as { message?: string } | null;
        throw new Error(body?.message ?? "Could not save passkey.");
      }
      showStatus("Passkey added.");
      await refreshList();
    } catch (err) {
      showStatus(passkeyErrorMessage(err));
    } finally {
      addBtn.disabled = false;
    }
  });

  void refreshList();
  root.dataset.ready = "1";
}
