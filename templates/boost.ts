export default function boost(button: HTMLButtonElement) {
  button.disabled = false;
  let count = 0;
  let frame = 0;
  button.onclick = () => {
    button.querySelector("output")!.value = String(++count).padStart(2, "0");
    const rotor = document.querySelector(".impeller")?.getAnimations()[0];
    if (!rotor) return;
    const start = performance.now();
    const from = rotor.playbackRate;
    const to = 1 + Math.log2(count + 1);
    cancelAnimationFrame(frame);
    function pulse(now: number) {
      const t = Math.min(1, (now - start) / 900);
      rotor?.updatePlaybackRate(from + (to - from) * t + 3 * Math.sin(Math.PI * t) ** 2);
      if (t < 1) frame = requestAnimationFrame(pulse);
    }
    frame = requestAnimationFrame(pulse);
  };
}
