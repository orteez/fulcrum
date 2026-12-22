import { describe, expect, it } from 'vitest';
import { observeWidth, type MeasurableElement, type ResizeObserverLike } from './observe-width';

class FakeObserver implements ResizeObserverLike {
  static instances: FakeObserver[] = [];
  disconnected = false;
  observed: MeasurableElement | null = null;
  constructor(private cb: () => void) {
    FakeObserver.instances.push(this);
  }
  observe(el: MeasurableElement) {
    this.observed = el;
  }
  disconnect() {
    this.disconnected = true;
  }
  fire() {
    this.cb();
  }
}

const el = (w: number) => {
  const state = { w };
  return { state, getBoundingClientRect: () => ({ width: state.w }) };
};

describe('observeWidth', () => {
  it('reports the initial width, follows resizes, ignores zero widths and disconnects on cleanup', () => {
    FakeObserver.instances.length = 0;
    const a = el(640.4);
    const seen: number[] = [];
    const stop = observeWidth(a, (w) => seen.push(w), FakeObserver);
    expect(seen).toEqual([640]);
    a.state.w = 340;
    FakeObserver.instances[0]!.fire();
    a.state.w = 0;
    FakeObserver.instances[0]!.fire();
    expect(seen).toEqual([640, 340]);
    stop();
    expect(FakeObserver.instances[0]!.disconnected).toBe(true);
  });

  it('observes a remounted element again (the surface the old [] effect never re-observed)', () => {
    FakeObserver.instances.length = 0;
    const seen: number[] = [];
    const first = el(900);
    const stopFirst = observeWidth(first, (w) => seen.push(w), FakeObserver);
    stopFirst(); // game view unmounts its surface...
    const second = el(340);
    observeWidth(second, (w) => seen.push(w), FakeObserver); // ...season view mounts a new one
    expect(FakeObserver.instances).toHaveLength(2);
    expect(FakeObserver.instances[1]!.observed).toBe(second);
    expect(seen).toEqual([900, 340]);
  });

  it('is a no-op without ResizeObserver (SSR / tests)', () => {
    const seen: number[] = [];
    const stop = observeWidth(el(500), (w) => seen.push(w), undefined);
    stop();
    expect(typeof stop).toBe('function');
    expect(seen).toEqual([]);
  });
});
