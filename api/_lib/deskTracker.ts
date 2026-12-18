// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
/**
 * Short-timeout access to the external trade tracker.
 * Failures resolve instead of throwing so the Discord post still goes out.
 */

export const DESK_TRACKER_TIMEOUT_MS = 3000;

export type TrackerFetchResult = {
  ok: boolean;
  status: number;
  body: string;
  error?: string;
};

export async function fetchTracker(
  url: string,
  init: RequestInit = {},
  timeoutMs = DESK_TRACKER_TIMEOUT_MS,
): Promise<TrackerFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const body = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, body: body.slice(0, 300), error: `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, body };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError' || controller.signal.aborted;
    return {
      ok: false,
      status: 0,
      body: '',
      error: aborted ? 'timeout' : (err?.message || 'fetch failed'),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** One line for the Discord post when the tracker could not be reached. */
export function trackerDegradeNote(failures: Array<'book' | 'cancel' | 'register'>): string | null {
  if (!failures.length) return null;
  const detail = failures.map((failure) => {
    if (failure === 'book') return 'open book not loaded';
    if (failure === 'cancel') return 'stale setups not cancelled';
    return 'new setups not registered';
  });
  return `Trade tracker unreachable — ${detail.join('; ')}.`;
}
