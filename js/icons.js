// Inline SVG icons. All draw on a 24-unit grid with the current text color.

const svg = (body, fill) =>
  `<svg viewBox="0 0 24 24" fill="${fill ? 'currentColor' : 'none'}" stroke="${fill ? 'none' : 'currentColor'}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  undo: svg('<path d="M9 7 4 12l5 5"/><path d="M4 12h10a5 5 0 0 1 0 10h-2"/>'),
  redo: svg('<path d="m15 7 5 5-5 5"/><path d="M20 12H10a5 5 0 0 0 0 10h2"/>'),
  play: svg('<path d="M7 4.5v15l12-7.5z"/>', true),
  pause: svg('<path d="M6.5 4.5h4v15h-4zM13.5 4.5h4v15h-4z"/>', true),
  start: svg('<path d="M6 5v14"/><path d="M19 5.5v13L9 12z" fill="currentColor"/>'),
  end: svg('<path d="M18 5v14"/><path d="M5 5.5v13L15 12z" fill="currentColor"/>'),
  prev: svg('<path d="M15 5.5v13L6 12z" fill="currentColor"/><path d="M19 6v12"/>'),
  next: svg('<path d="M9 5.5v13l9-6.5z" fill="currentColor"/><path d="M5 6v12"/>'),
  select: svg('<path d="M6 3.5 18.5 13l-5.6.9 3.2 6-2.3 1.2-3.2-6L6 19z"/>', true),
  razor: svg('<path d="M4 15.5 15 4.5l4.5 4.5-11 11H4z"/><path d="m12 7.5 4.5 4.5"/>'),
  snap: svg('<path d="M5 4v8a7 7 0 0 0 14 0V4h-4v8a3 3 0 0 1-6 0V4z"/><path d="M5 8h4M15 8h4"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
  eye: svg('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'),
  eyeOff: svg('<path d="M4 4l16 16"/><path d="M9.6 6A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.9 3.7M6.3 7.6A16 16 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 3.6-.8"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  unlock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/>'),
  minus: svg('<path d="M6 12h12"/>'),
  plus: svg('<path d="M6 12h12M12 6v12"/>'),
  keys: svg('<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7 14h10"/>'),
  x: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  wave: svg('<path d="M4 10v4M8 6v12M12 9v6M16 4v16M20 10v4"/>'),
  image: svg('<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="m4 16 4.5-4.5 4 4 3-3 4.5 4.5"/><circle cx="9" cy="9.5" r="1.3"/>'),
  film: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M8 4.5v15M16 4.5v15M3.5 9.5H8M3.5 14.5H8M16 9.5h4.5M16 14.5h4.5"/>'),
};
