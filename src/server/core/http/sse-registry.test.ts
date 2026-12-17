import { describe, expect, it, vi } from 'vitest';
import { createSseSessionRegistry } from './sse-registry.js';

describe('createSseSessionRegistry', () => {
  it('closes all streams bound to sid-1 while leaving sid-2 and anonymous streams open', () => {
    const registry = createSseSessionRegistry();
    const closeSid1A = vi.fn();
    const closeSid1B = vi.fn();
    const closeSid2 = vi.fn();
    const closeAnon = vi.fn();

    registry.track('sid-1', closeSid1A);
    registry.track('sid-1', closeSid1B);
    registry.track('sid-2', closeSid2);
    registry.track(undefined, closeAnon);

    registry.closeForSession('sid-missing');
    expect(closeSid1A).not.toHaveBeenCalled();
    expect(closeSid2).not.toHaveBeenCalled();
    expect(closeAnon).not.toHaveBeenCalled();

    registry.closeForSession('sid-1');
    expect(closeSid1A).toHaveBeenCalledTimes(1);
    expect(closeSid1B).toHaveBeenCalledTimes(1);
    expect(closeSid2).not.toHaveBeenCalled();
    expect(closeAnon).not.toHaveBeenCalled();

    // Subsequent closeForSession('sid-1') is a no-op once streams were closed and evicted.
    registry.closeForSession('sid-1');
    expect(closeSid1A).toHaveBeenCalledTimes(1);
    expect(closeSid1B).toHaveBeenCalledTimes(1);
  });

  it('closes every remaining stream idempotently on closeAll(), even when close callbacks re-enter untrack()', () => {
    const registry = createSseSessionRegistry();
    const closeSid1 = vi.fn();
    const closeAnon = vi.fn();
    let untrackSelf = () => {};
    const closeSelfUntracking = vi.fn(() => {
      untrackSelf();
      untrackSelf();
    });

    registry.track('sid-1', closeSid1);
    registry.track(undefined, closeAnon);
    untrackSelf = registry.track('sid-2', closeSelfUntracking);

    registry.closeAll();
    expect(closeSid1).toHaveBeenCalledTimes(1);
    expect(closeAnon).toHaveBeenCalledTimes(1);
    expect(closeSelfUntracking).toHaveBeenCalledTimes(1);

    registry.closeAll();
    expect(closeSid1).toHaveBeenCalledTimes(1);
    expect(closeAnon).toHaveBeenCalledTimes(1);
    expect(closeSelfUntracking).toHaveBeenCalledTimes(1);
  });

  it('does not invoke close callbacks for streams that untracked before closeForSession or closeAll', () => {
    const registry = createSseSessionRegistry();
    const closeDisconnected = vi.fn();
    const closeActive = vi.fn();

    const untrackDisconnected = registry.track('sid-1', closeDisconnected);
    registry.track('sid-1', closeActive);

    untrackDisconnected();
    untrackDisconnected();

    registry.closeForSession('sid-1');
    expect(closeDisconnected).not.toHaveBeenCalled();
    expect(closeActive).toHaveBeenCalledTimes(1);
  });
});
