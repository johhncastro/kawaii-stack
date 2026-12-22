// The drawings: every service's cat, and the kawaii-stack mark.

const NS = 'http://www.w3.org/2000/svg';

const HEAD = 'M9 4Q11 2 13.5 4L23 13Q32 11 41 13L50.5 4Q53 2 55 4Q60 16 60 31Q59 53 32 53Q5 53 4 31Q4 16 9 4Z';
const MOUTH = 'M27.5 39q2.25 3 4.5 0q2.25 3 4.5 0';
const EYES = {
  happy: 'M16 34l5-6 5 6M38 34l5-6 5 6',
  open: 'M21 30v3M43 30v3',
  out: 'M17 28l7 7M24 28l-7 7M40 28l7 7M47 28l-7 7',
  ouch: 'M17 27l7 4-7 4M47 27l-7 4 7 4',
  asleep: 'M16 31q5 3 10 0M38 31q5 3 10 0',
};

// Two-row half-block letters, the same as in src/banner.js.
const MARK = [
  '█▄▀ ▄▀█ █ █ █ ▄▀█ █ █ ▄▄ ▄▀▀ ▀█▀ ▄▀█ ▄▀▀ █▄▀',
  '█ █ █▀█ ▀▄▀▄▀ █▀█ █ █    ▄██  █  █▀█ ▀▄▄ █ █',
];

function draw(tag, attributes, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  el.append(...children);
  return el;
}

// The state is always written beside it, so a screen reader can skip it.
export function cat(color, face) {
  const svg = draw('svg', { class: 'cat', viewBox: '0 0 64 56', 'aria-hidden': 'true' },
    draw('path', { class: 'fur', d: HEAD }),
    draw('path', { class: `eyes ${face}`, d: EYES[face] }),
    draw('path', { class: 'mouth', d: MOUTH }));
  svg.style.setProperty('--fur', color);
  return svg;
}

export function mark() {
  let d = '';
  MARK.forEach((row, y) => [...row].forEach((c, x) => {
    // A little wider than its cell, so that no seams show.
    if ('█▀'.includes(c)) d += `M${x} ${y * 2}h1.02v1.02h-1.02z`;
    if ('█▄'.includes(c)) d += `M${x} ${y * 2 + 1}h1.02v1.02h-1.02z`;
  }));
  return draw('svg', { class: 'mark', viewBox: `0 0 ${MARK[0].length} 4`, role: 'img', 'aria-label': 'kawaii-stack' },
    draw('path', { d }));
}
