import { enhance } from "bloodjet";

function PasskeyLogin({ autofill = true }: { autofill?: boolean }) {
  return (
    <div data-autofill={autofill ? "on" : "off"}>
      <button type="button" data-passkey-signin hidden>
        Sign in with a passkey
      </button>
      <p role="alert" data-passkey-error hidden />
    </div>
  );
}

export default enhance(import.meta, PasskeyLogin, "./passkey-login.client.ts");
