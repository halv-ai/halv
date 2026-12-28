import { useLayoutEffect, useMemo } from "react";

/** One piece of async work, tied to the owner that started it. */
interface Operation {
  /** The owner at the start. Send external writes here, not to the owner on screen. */
  readonly owner: string;
  /** Aborts when the operation stops being current. */
  readonly signal: AbortSignal;
  /** False after a newer operation with the same key, a new owner or an unmount. */
  isCurrent(): boolean;
}

export interface OperationScope {
  /** Starts an operation and cancels the previous one with the same key. */
  begin(key: string): Operation;
  cancelAll(): void;
}

interface OwnedScope extends OperationScope {
  activate(): void;
  deactivate(): void;
}

/**
 * The operations of one visit to one owner. While the scope is inactive,
 * `begin` returns an operation that is already cancelled and stays so.
 */
export function createOperationScope(owner: string): OwnedScope {
  const latest = new Map<string, AbortController>();
  let active = true;

  const cancelAll = () => {
    const controllers = [...latest.values()];
    latest.clear();
    for (const controller of controllers) controller.abort();
  };

  return {
    begin(key) {
      const controller = new AbortController();
      const { signal } = controller;
      if (active) {
        const previous = latest.get(key);
        latest.set(key, controller);
        previous?.abort();
      } else {
        controller.abort();
      }
      return { owner, signal, isCurrent: () => !signal.aborted };
    },
    cancelAll,
    activate() {
      active = true;
    },
    deactivate() {
      active = false;
      cancelAll();
    },
  };
}

/**
 * Operations of a component, for the account, conversation or workspace that it
 * shows. All of them stop being current when `owner` changes, when `active`
 * turns false and on unmount. A return to an earlier owner starts a new scope,
 * so its old operations stay cancelled.
 *
 * The last operation of a key wins. Use that for reads and screen updates only:
 * the result of a send that was accepted still belongs to `operation.owner`.
 */
export function useOperationScope(owner: string, active = true): OperationScope {
  const scope = useMemo(() => createOperationScope(owner), [owner]);
  // A layout effect runs in the commit that shows the new owner, so no result
  // can arrive between the two.
  useLayoutEffect(() => {
    if (active) scope.activate();
    else scope.deactivate();
    return () => scope.deactivate();
  }, [scope, active]);
  return scope;
}
