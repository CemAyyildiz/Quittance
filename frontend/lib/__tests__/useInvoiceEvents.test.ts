import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useInvoiceEvents,
  type InvoiceEventsStatus,
  type UseInvoiceEventsOptions,
} from '../useInvoiceEvents';

/** Enough of EventSource for the hook: listeners, open, error, close. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readyState = FakeEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  static get latest(): FakeEventSource {
    return FakeEventSource.instances[FakeEventSource.instances.length - 1];
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  open() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event('open'));
  }

  emit(type: string, data: unknown, lastEventId = '') {
    const event = new MessageEvent(type, { data: JSON.stringify(data), lastEventId });
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  fail() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.(new Event('error'));
  }
}

let visibility: DocumentVisibilityState = 'visible';

function setVisibility(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

interface Harness {
  status: () => InvoiceEventsStatus;
  rerender: (options: UseInvoiceEventsOptions) => void;
  unmount: () => void;
}

function Probe({
  options,
  onStatus,
}: {
  options: UseInvoiceEventsOptions;
  onStatus: (status: InvoiceEventsStatus) => void;
}): ReactNode {
  onStatus(useInvoiceEvents(options).status);
  return null;
}

function render(options: UseInvoiceEventsOptions): Harness {
  const root: Root = createRoot(document.createElement('div'));
  let status: InvoiceEventsStatus = 'idle';
  const draw = (next: UseInvoiceEventsOptions) =>
    act(() => {
      root.render(createElement(Probe, { options: next, onStatus: (s) => (status = s) }));
    });
  draw(options);
  return {
    status: () => status,
    rerender: draw,
    unmount: () => act(() => root.unmount()),
  };
}

const URL = 'http://api.test/api/invoices/inv-1/events';

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
  vi.stubGlobal('EventSource', FakeEventSource);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useInvoiceEvents', () => {
  it('connects and delivers the snapshot and changes', () => {
    const onSnapshot = vi.fn();
    const onEvent = vi.fn();
    const poll = vi.fn();
    const hook = render({ url: URL, onSnapshot, onEvent, poll });

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.latest.url).toBe(URL);
    expect(hook.status()).toBe('connecting');

    act(() => {
      FakeEventSource.latest.open();
      FakeEventSource.latest.emit('snapshot', { invoice: { id: 'inv-1', status: 'PENDING' } }, 'e-1');
      FakeEventSource.latest.emit(
        'invoice',
        { type: 'paid', invoiceId: 'inv-1', invoice: { id: 'inv-1', status: 'PAID' } },
        'e-2',
      );
    });

    expect(hook.status()).toBe('open');
    expect(onSnapshot).toHaveBeenCalledWith({ invoice: { id: 'inv-1', status: 'PENDING' } });
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'paid' }));
    expect(poll).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('reconnects with backoff and resumes from the last event id', () => {
    const hook = render({ url: URL, poll: vi.fn(), initialBackoffMs: 1000 });
    const first = FakeEventSource.latest;
    act(() => {
      first.open();
      first.emit('invoice', { type: 'extended' }, 'abc-7');
      first.fail();
    });

    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1000));
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.latest.url).toBe(`${URL}?lastEventId=abc-7`);

    // A second failure without opening waits twice as long.
    act(() => FakeEventSource.latest.fail());
    act(() => vi.advanceTimersByTime(1999));
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeEventSource.instances).toHaveLength(3);
    hook.unmount();
  });

  it('heartbeats keep the connection; silence past staleAfterMs reconnects', () => {
    const hook = render({ url: URL, staleAfterMs: 1000, initialBackoffMs: 10 });
    act(() => FakeEventSource.latest.open());
    for (let i = 0; i < 5; i += 1) {
      act(() => {
        vi.advanceTimersByTime(900);
        FakeEventSource.latest.emit('heartbeat', { serverTime: 'now' });
      });
    }
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => vi.advanceTimersByTime(1000));
    expect(FakeEventSource.instances[0].closed).toBe(true);
    act(() => vi.advanceTimersByTime(10));
    expect(FakeEventSource.instances).toHaveLength(2);
    hook.unmount();
  });

  it('falls back to slow polling when the stream cannot be established, and stops once it opens', async () => {
    const poll = vi.fn().mockResolvedValue(undefined);
    const hook = render({
      url: URL,
      poll,
      failuresBeforeFallback: 3,
      initialBackoffMs: 100,
      pollIntervalMs: 30_000,
    });

    act(() => FakeEventSource.latest.fail());
    act(() => vi.advanceTimersByTime(100));
    act(() => FakeEventSource.latest.fail());
    expect(poll).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(200));
    act(() => FakeEventSource.latest.fail());

    expect(hook.status()).toBe('fallback');
    expect(poll).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(30_000));
    expect(poll).toHaveBeenCalledTimes(2);

    // It keeps trying the stream; when one opens, polling stops.
    act(() => vi.advanceTimersByTime(400));
    act(() => FakeEventSource.latest.open());
    expect(hook.status()).toBe('open');
    act(() => vi.advanceTimersByTime(90_000));
    expect(poll).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it('polls when EventSource does not exist', () => {
    vi.stubGlobal('EventSource', undefined);
    const poll = vi.fn();
    const hook = render({ url: URL, poll, pollIntervalMs: 5000 });
    expect(hook.status()).toBe('fallback');
    // The page loaded its own data; the first poll waits one interval.
    expect(poll).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(5000));
    expect(poll).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('polls when there is no stream URL (mock API)', () => {
    const poll = vi.fn();
    const hook = render({ url: null, poll, pollIntervalMs: 30_000 });
    expect(FakeEventSource.instances).toHaveLength(0);
    act(() => vi.advanceTimersByTime(30_000));
    expect(poll).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('does nothing when disabled', () => {
    const poll = vi.fn();
    const hook = render({ url: URL, enabled: false, poll });
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(poll).not.toHaveBeenCalled();
    expect(hook.status()).toBe('idle');
    hook.unmount();
  });

  it('releases the stream after the tab is hidden for a while and resumes on return', () => {
    const hook = render({ url: URL, hiddenGraceMs: 60_000, staleAfterMs: 10 * 60_000 });
    act(() => {
      FakeEventSource.latest.open();
      FakeEventSource.latest.emit('snapshot', { invoice: {} }, 'ep-3');
    });

    act(() => setVisibility('hidden'));
    act(() => vi.advanceTimersByTime(59_999));
    expect(FakeEventSource.latest.closed).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeEventSource.latest.closed).toBe(true);

    // An hour in the background opens nothing.
    act(() => vi.advanceTimersByTime(60 * 60_000));
    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => setVisibility('visible'));
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.latest.url).toBe(`${URL}?lastEventId=ep-3`);
    hook.unmount();
  });

  it('keeps the stream through a brief hide', () => {
    const hook = render({ url: URL, hiddenGraceMs: 60_000, staleAfterMs: 10 * 60_000 });
    act(() => FakeEventSource.latest.open());
    act(() => setVisibility('hidden'));
    act(() => vi.advanceTimersByTime(30_000));
    act(() => setVisibility('visible'));
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.latest.closed).toBe(false);
    hook.unmount();
  });

  it('reports a reset', () => {
    const onReset = vi.fn();
    const hook = render({ url: URL, onReset });
    act(() => {
      FakeEventSource.latest.open();
      FakeEventSource.latest.emit('reset', { reason: 'buffer-exceeded' });
    });
    expect(onReset).toHaveBeenCalledWith('buffer-exceeded');
    hook.unmount();
  });

  it('uses the latest callbacks without reconnecting', () => {
    const first = vi.fn();
    const second = vi.fn();
    const hook = render({ url: URL, onEvent: first });
    hook.rerender({ url: URL, onEvent: second });
    act(() => {
      FakeEventSource.latest.open();
      FakeEventSource.latest.emit('invoice', { type: 'paid' }, 'x-1');
    });
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('closes the stream and stops timers on unmount', () => {
    const hook = render({ url: URL, initialBackoffMs: 10 });
    const source = FakeEventSource.latest;
    hook.unmount();
    expect(source.closed).toBe(true);
    act(() => vi.advanceTimersByTime(120_000));
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
