/** The current value of a signal, or the value itself. Reading it subscribes the component being rendered. */
export function unwrapSignal(value: unknown): unknown {
  const signal = value as { peek?: unknown; value?: unknown } | null | undefined;
  return typeof signal?.peek === "function" && "value" in signal ? signal.value : value;
}
