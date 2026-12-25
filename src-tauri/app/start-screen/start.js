'use strict';
(() => {
  const [starting, problem, actions, retry, logs, quit] =
    ['starting', 'problem', 'actions', 'retry', 'show-logs', 'quit'].map((id) => document.getElementById(id));
  const [heading, rest] = problem.children;
  const [doing, detail] = starting.querySelectorAll('h1, p');
  let shown = null;
  let isUpgrade = false;

  // The app calls this with what keeps it from starting, or with null while it starts. An upgrade of the
  // owner's data can come first. The app says the same thing twice if it can't know whether the page was
  // there the first time.
  function show(message, isUpgrading = false) {
    if (message === shown && isUpgrading === isUpgrade) return;
    shown = message;
    isUpgrade = isUpgrading;
    doing.textContent = isUpgrading ? 'Updating your data' : 'Starting Software Factory';
    detail.textContent = isUpgrading ? 'This can take a few minutes' : 'Opening your workspace';
    const isStuck = message !== null;
    if (isStuck) {
      const end = `${message} `.indexOf('. ');
      heading.textContent = end < 0 ? message : message.slice(0, end);
      rest.textContent = end < 0 ? '' : message.slice(end + 2);
    }
    starting.hidden = isStuck;
    problem.hidden = !isStuck;
    actions.hidden = !isStuck;
    if (isStuck) retry.focus();
  }

  const call = (command) => window.__TAURI_INTERNALS__.invoke(command);
  retry.addEventListener('click', () => {
    const before = shown;
    show(null);
    // If the app can't be asked, it won't answer either, and the page would say "Starting" forever.
    call('retry').catch(() => show(before));
  });
  logs.addEventListener('click', () => call('show_logs'));
  quit.addEventListener('click', () => call('quit'));

  window.startScreen = { show };
})();
