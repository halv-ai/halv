/** What each side of a send does with the message. */
export type SendPlace = {
  /** Empties the field at send time. The receipt then holds the copy. */
  clear?: () => void;
  /** Drops the copy the sender still has. Runs only after the message is stored. */
  discard?: () => void;
  /** Puts the message back in the field or in the queue. */
  giveBack?: () => void;
};

export type SendReceipt = {
  /** Storage, the queue or the agent has the message. */
  stored: () => void;
  /** Nothing has the message, so the sender gets it back. */
  refused: () => void;
};

/**
 * The only way to take a message out of a field or a queue when it is sent.
 * End the receipt as `stored` or `refused`. Only the first end counts, so a
 * late error cannot give back a message that was stored.
 */
export function holdForSend({ clear, discard, giveBack }: SendPlace): SendReceipt {
  let open = true;
  const end = (action?: () => void) => () => {
    if (!open) return;
    open = false;
    action?.();
  };
  clear?.();
  return { stored: end(discard), refused: end(giveBack) };
}
