/** Identifier for 24×24 stroke icons rendered across shell navigation and controls. */
export type IconName =
  | 'overview' | 'runs' | 'issues' | 'brainstorming' | 'pull-requests' | 'insights' | 'information' | 'repositories' | 'jobs' | 'agents' | 'plugins' | 'skills' | 'mcp-servers' | 'host' | 'desktop' | 'settings'
  | 'search' | 'menu' | 'chevron' | 'check' | 'plus' | 'external' | 'refresh' | 'stop' | 'keyboard'
  | 'copy' | 'collapse' | 'expand' | 'alert' | 'back' | 'forward' | 'close';

/** SVG path data for a 24 × 24 viewBox, drawn at 16px with 1.5px round strokes. */
export const icons: Record<IconName, string> = {
  overview: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  runs: 'M3 12h4l3-7 4 14 3-7h4',
  issues: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
  brainstorming: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM2 16c1 3 22-5 20-8-.4-.8-2-.9-4-.6M6 17c-2 .4-3.6 .1-4-1ZM12 10a2 2 0 1 0 0 4 2 2 0 1 0 0-4Z',
  'pull-requests': 'M6 8v8M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM18 16V9a3 3 0 0 0-3-3h-4m2-2-2 2 2 2',
  insights: 'M4 20V4m0 16h16M8 16v-4m5 4V8m5 8v-6',
  information: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5m0-9h.01',
  repositories: 'M4 5a2 2 0 0 1 2-2h13v14H6a2 2 0 0 0 0 4h13M4 5v14M9 3v8l2-2 2 2V3',
  jobs: 'M12 6v6l4 2M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9z',
  agents: 'M12 3v3M7 8h10a2 2 0 0 1 2 2v6a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-6a2 2 0 0 1 2-2zM9 13h.01M15 13h.01M9 16h6',
  plugins: 'M12 3 4 7.5v9L12 21l8-4.5v-9L12 3zm0 0v9m0 9v-9m8-4.5L12 12 4 7.5',
  skills: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11',
  'mcp-servers': 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
  host: 'M4 5h16v11H4zM8 20h8M12 16v4M8 9l3 2.5L8 14M13 14h3',
  desktop: 'M4 5h16v14H4zM4 9h16M7 7h.01M10 7h.01',
  settings: 'M4 7h16M4 17h16M9 4v6m6 4v6',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm9 16-4-4',
  menu: 'M4 6h16M4 12h16M4 18h16',
  keyboard: 'M3 5h18v14H3zM6 9h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M6 12h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M8 15h8',
  chevron: 'm6 9 6 6 6-6',
  check: 'm5 12 5 5L20 7',
  copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
  collapse: 'M3 4h18v16H3zM9 4v16m7-11-3 3 3 3',
  expand: 'M3 4h18v16H3zM9 4v16m5-11 3 3-3 3',
  alert: 'M12 3 2 20h20L12 3zm0 6v5m0 3h.01',
  plus: 'M12 5v14M5 12h14',
  external: 'M14 5h5v5m0-5-9 9M19 14v5H5V5h5',
  refresh: 'M20 12a8 8 0 1 1-2.34-5.66L20 9m0-5v5h-5',
  back: 'M19 12H5m6-6-6 6 6 6',
  forward: 'M5 12h14m-6-6 6 6-6 6',
  close: 'M6 6l12 12M18 6 6 18',
  stop: 'M7 7h10v10H7z',
};
