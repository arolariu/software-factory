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
  target.dataset['factoryAppReady'] = 'true';
  await fetch('/__factory_desktop_ready', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      marker: 'factory-dom-ready',
      origin: window.location.origin,
    }),
    keepalive: true,
  }).catch(() => undefined);
}

export function mountPortal(target: HTMLElement | null) {
  if (!target) return undefined;
  const portal = mount(AppShell, { target });
  void publishMountedReadiness(target);
  return portal;
}

mountPortal(document.getElementById('app'));
