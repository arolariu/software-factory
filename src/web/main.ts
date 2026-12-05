import { mount } from 'svelte';
import AppShell from './AppShell.svelte';

export function mountPortal(target: HTMLElement | null) {
  if (!target) return undefined;
  const portal = mount(AppShell, { target });
  target.dataset['factoryAppReady'] = 'true';
  return portal;
}

mountPortal(document.getElementById('app'));
