import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  try {
    window.sessionStorage.clear();
    window.localStorage.clear();
  } catch {
    // storage unavailable
  }
  vi.restoreAllMocks();
});

// jsdom has no clipboard and no dialogs; the dashboard uses both defensively.
Object.defineProperty(window.navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async () => undefined },
});
window.confirm = () => true;
