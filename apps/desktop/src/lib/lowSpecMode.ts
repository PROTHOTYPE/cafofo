import { useSyncExternalStore } from "react";

const LOW_SPEC_STORAGE_KEY = "cafofo:low-spec-mode:v1";

let lowSpecEnabled = loadInitialLowSpec();
let windowActive =
  typeof document === "undefined"
    ? true
    : !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());

const lowSpecListeners = new Set<() => void>();
const windowActivityListeners = new Set<() => void>();

function loadInitialLowSpec(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(LOW_SPEC_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function applyLowSpecClass(enabled: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("cafofo-low-spec", enabled);
}

export function initLowSpecMode(): void {
  applyLowSpecClass(lowSpecEnabled);
}

export function isLowSpecModeEnabled(): boolean {
  return lowSpecEnabled;
}

export function setLowSpecMode(enabled: boolean): void {
  if (lowSpecEnabled === enabled) return;
  lowSpecEnabled = enabled;
  applyLowSpecClass(enabled);
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LOW_SPEC_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // ignore quota errors
    }
  }
  for (const listener of lowSpecListeners) {
    listener();
  }
}

export function useLowSpecMode(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(
    (cb) => {
      lowSpecListeners.add(cb);
      return () => {
        lowSpecListeners.delete(cb);
      };
    },
    () => lowSpecEnabled,
    () => false,
  );
  return [enabled, setLowSpecMode];
}

export function notifyWindowActivity(focused: boolean, hidden: boolean): void {
  const nextActive = !hidden && focused;
  if (windowActive === nextActive) return;
  windowActive = nextActive;
  for (const listener of windowActivityListeners) {
    listener();
  }
}

export function useWindowActive(): boolean {
  return useSyncExternalStore(
    (cb) => {
      windowActivityListeners.add(cb);
      return () => {
        windowActivityListeners.delete(cb);
      };
    },
    () => windowActive,
    () => true,
  );
}
