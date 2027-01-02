import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Set by the dev server while it answers another computer, or a request that another website caused in a browser here.
 * They can choose texts, so nothing of them is kept for the tools of a coding agent, and the terminal marks it.
 */
export const fromElsewhere = new AsyncLocalStorage<true>();

/** For what a request leaves open, such as a socket. The network or another visitor can be the next one to touch it. */
export const runAsArrived = <T>(isElsewhere: boolean, fn: () => T): T =>
  isElsewhere ? fromElsewhere.run(true, fn) : fn();
