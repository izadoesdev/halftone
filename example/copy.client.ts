export default function mount(root: HTMLElement, { command }: { command: string }) {
  const button = root.querySelector("button")!;
  button.onblur = () => {
    button.textContent = "Copy";
  };
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(command);
      button.textContent = "Copied";
    } catch {
      window.getSelection()?.selectAllChildren(root.querySelector("code")!);
      button.textContent = "Retry";
    }
  };
}
