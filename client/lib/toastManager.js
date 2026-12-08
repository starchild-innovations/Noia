import { toasts } from "../stores.js";

let nextId = 1;

// An error names what to fix (a rejected key, a model name), so it stays up
// long enough to read; a plain notice goes sooner.
export const TOAST_MS = { info: 3500, error: 10000 };

export function addToast(message, type = "info") {
  const id = nextId++;
  toasts.update((t) => [...t, { id, message, type }]);
  setTimeout(() => {
    toasts.update((t) => t.filter((toast) => toast.id !== id));
  }, TOAST_MS[type] || TOAST_MS.info);
}
