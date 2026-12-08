import { mount, tick } from 'svelte';
import AppShell from './AppShell.svelte';

async function waitForPortalContent(target: HTMLElement) {
  await tick();
  if (target.firstElementChild) return true;
  return new Promise<boolean>((resolve) => {
    let complete = false;
    let timeout = 0;
    const finish = () => {
      if (complete || !target.firstElementChild) return;
      complete = true;
      observer.disconnect();
      clearTimeout(timeout);
      resolve(true);
    };
    const observer = new MutationObserver(finish);
    timeout = window.setTimeout(() => {
      if (complete) return;
      observer.disconnect();
      resolve(false);
    }, 30_000);
    observer.observe(target, { childList: true, subtree: true });
    finish();
  });
}

export async function publishMountedReadiness(target: HTMLElement) {
  if (!await waitForPortalContent(target)) return;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch('/__factory_desktop_ready', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          marker: 'factory-dom-ready',
          origin: window.location.origin,
        }),
        keepalive: true,
        signal: controller.signal,
      });
      if (response.ok) {
        target.dataset['factoryAppReady'] = 'true';
        return;
      }
      if (response.status === 404) return;
    } catch {
      // The native portal can finish mounting before its controlled origin is ready.
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < 11) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
    }
  }
}

export function mountPortal(target: HTMLElement | null) {
  if (!target) return undefined;
  const portal = mount(AppShell, { target });
  void publishMountedReadiness(target);
  return portal;
}

mountPortal(document.getElementById('app'));
