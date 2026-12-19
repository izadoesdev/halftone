import { enhance } from "halftonejs";

function Install({ command }: { command: string }) {
  return (
    <div class="install">
      <code>{command}</code>
      <button type="button" aria-live="polite">
        Copy
      </button>
    </div>
  );
}

export default enhance(import.meta, Install, "./copy.client.ts");
