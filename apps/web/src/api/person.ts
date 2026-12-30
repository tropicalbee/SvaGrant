// Who the header names. Apart from the sessions, so the landing page does not
// download them.
import { useSyncExternalStore } from "react";

export type SignedIn = { name: string; signOut: () => void } | null;
/** The desk's header: a staff name, or only the way out of a practice desk. */
export type Staff = {
  name?: string;
  label: string;
  signOut: () => void;
} | null;

function holder<T>(start: T) {
  let current = start;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const get = () => current;
  return {
    set: (next: T) => {
      current = next;
      listeners.forEach((listener) => listener());
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  };
}

const person = holder<SignedIn>(null);
const staff = holder<Staff>(null);

export const setPerson = person.set;
export const usePerson = person.use;
export const setStaff = staff.set;
export const useStaff = staff.use;
