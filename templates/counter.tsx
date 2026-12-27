import { useState } from "preact/hooks";
import { island } from "bloodjet";

function Counter({ start = 0 }: { start?: number }) {
  const [count, setCount] = useState(start);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      Count: {count}
    </button>
  );
}

export default island(import.meta, Counter, "idle");
