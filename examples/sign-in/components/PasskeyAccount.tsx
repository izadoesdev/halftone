import { enhance } from "bloodjet";

function PasskeyAccount() {
  return (
    <section>
      <h2>Passkeys</h2>
      <button type="button" data-passkey-add hidden>
        Add a passkey
      </button>
      <p role="alert" data-passkey-status hidden />
      <ul data-passkey-list />
    </section>
  );
}

export default enhance(import.meta, PasskeyAccount, "./passkey-account.client.ts");
