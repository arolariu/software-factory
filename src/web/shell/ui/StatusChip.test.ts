import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Family } from './status-families.js';
import StatusChip from './StatusChip.svelte';
import '../../portal.css';

const labels: Record<Family, string> = {
  decision: 'Needs your answer', action: 'Reconnect required', working: 'Running', ready: 'Ready for review', done: 'Completed',
  waiting: 'Waiting for others on GitHub', stopped: 'Stopped', failed: 'Failed', unknown: 'Unknown state',
};
const stroke = 'rgb(131, 135, 168)';
const muted = 'rgb(83, 91, 118)';
const noFill = 'rgba(0, 0, 0, 0)';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  // Rows colour their own text, so a chip's ink has to come from its family.
  target.style.color = 'rgb(255, 0, 255)';
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
});

function chip(family: Family) {
  app = mount(StatusChip, { target, props: { status: { family, label: labels[family] } } });
  return target.querySelector<HTMLElement>('.status')!;
}

const look = (family: Family) => getComputedStyle(chip(family));

it('explains who can move a waiting record without requiring color', async () => {
  app = mount(StatusChip, { target, props: { status: { family: 'waiting', label: 'Waiting' }, explain: true } });
  await tick();
  const status = target.querySelector<HTMLElement>('.status')!;
  expect(status.tabIndex).toBe(0);
  expect(status.getAttribute('aria-description')).toMatch(/external/);
});

it.each(Object.entries(labels) as [Family, string][])('shows the %s family in its words', (family, label) => {
  const element = chip(family);
  expect([element.textContent, element.getAttribute('data-family')]).toEqual([label, family]);
});

it.each([
  ['decision', 'rgb(255, 240, 215)', 'rgb(129, 65, 14)'],
  ['working', 'rgb(232, 238, 250)', 'rgb(35, 74, 140)'],
  ['ready', 'rgb(227, 241, 231)', 'rgb(29, 103, 56)'],
  ['waiting', 'rgb(238, 240, 245)', 'rgb(75, 83, 112)'],
  ['failed', 'rgb(252, 232, 234)', 'rgb(188, 38, 52)'],
] as const)('fills the %s chip with its hue', (family, fill, ink) => {
  const style = look(family);
  expect([style.backgroundColor, style.color]).toEqual([fill, ink]);
});

it('outlines an action in the stroke on the surface, never in amber', () => {
  const style = look('action');
  expect([style.borderTopStyle, style.borderTopColor, style.backgroundColor, style.color])
    .toEqual(['solid', stroke, 'rgb(255, 255, 255)', 'rgb(36, 41, 73)']);
});

it('dashes an unknown state in its muted ink, with no fill', () => {
  const style = look('unknown');
  expect([style.borderTopStyle, style.borderTopColor, style.backgroundColor, style.color])
    .toEqual(['dashed', muted, noFill, muted]);
});

it.each([
  ['done', 'rgb(29, 103, 56)'],
  ['stopped', 'rgb(75, 83, 112)'],
] as const)('shows the %s chip in its ink, with no fill', (family, ink) => {
  const style = look(family);
  expect([style.backgroundColor, style.color]).toEqual([noFill, ink]);
});

it('stands as tall as a grey chip beside it, such as a session role', () => {
  const role = document.createElement('span');
  role.className = 'chip';
  role.textContent = 'Implementer';
  target.append(role);
  const element = chip('working');
  expect(element.getBoundingClientRect().height).toBe(role.getBoundingClientRect().height);
});
