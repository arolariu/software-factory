import { mount, tick } from 'svelte';
import AppShell from './AppShell.svelte';

async function publishMountedReadiness(target: HTMLElement) {
  await tick();
  if (!target.querySelector('nav[aria-label="Factory"]')) return;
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
