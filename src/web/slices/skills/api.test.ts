import { expect, it } from 'vitest';
import { droppedSkillFolder, fieldMessage, selectionProblem } from './api.js';
import { SKILL_BUDGET_LIMITS } from './constants.js';

const file = (name: string) => ({
  name, isFile: true, isDirectory: false, file: (done: (file: File) => void) => done(new File(['x'], name)),
});
function folder(name: string, ...pages: object[][]) {
  return { name, isFile: false, isDirectory: true, createReader: () => {
    const left = [...pages];
    return { readEntries: (done: (page: object[]) => void) => done(left.shift() ?? []) };
  } } as unknown as FileSystemDirectoryEntry;
}

it('reads every batch of a dropped folder, without its own name, system clutter or unreadable entries', async () => {
  const unreadable = { name: 'socket', isFile: false, isDirectory: false };
  const dropped = folder('triage', [file('SKILL.md'), file('.DS_Store'), unreadable], [folder('scripts', [file('check.sh')])]);
  expect((await droppedSkillFolder(dropped)).map(({ path }) => path)).toEqual(['SKILL.md', 'scripts/check.sh']);
});

it('stops reading a dropped folder once it exceeds the file limit', async () => {
  const names = Array.from({ length: SKILL_BUDGET_LIMITS.files + 5 }, (_, index) => file(`f${index}`));
  const picked = await droppedSkillFolder(folder('big', [folder('deep', names)], [file('later')]));
  expect(picked).toHaveLength(SKILL_BUDGET_LIMITS.files + 1);
  expect(selectionProblem(picked)).toBe('TOO_MANY_FILES');
});

it('names the refused file, or its position when the server counts one that was not sent', () => {
  const code = 'PATH_DUPLICATE';
  const sent = [{ path: 'scripts/check.sh' }];
  expect(fieldMessage({ field: 'files[0]', code }, sent)).toMatch(/^scripts\/check\.sh /);
  expect(fieldMessage({ field: 'files[1]', code }, sent)).toMatch(/^File 2 /);
  expect(fieldMessage({ field: 'name', code }, sent)).toMatch(/^name /);
});
