/** What is typed for the next commit of a worktree. Only the text field draws itself again when it changes. */
export type Message = {
  read(): string;
  write(text: string): void;
  /** For `useSyncExternalStore`. */
  subscribe(onChange: () => void): () => void;
};

/** Keeps a message for each worktree for as long as the panel is open. */
export function createMessages(): (place: string) => Message {
  const messages = new Map<string, Message>();
  return (place) => {
    const message = messages.get(place) ?? createMessage();
    messages.set(place, message);
    return message;
  };
}

function createMessage(): Message {
  let text = "";
  const listeners = new Set<() => void>();
  return {
    read: () => text,
    write(next) {
      text = next;
      for (const onChange of listeners) onChange();
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    },
  };
}
