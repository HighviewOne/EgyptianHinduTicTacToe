'use strict';

// Integration tests that boot the real page (index.html + all scripts) in
// jsdom with fake timers, to cover timing bugs that pure unit tests can't:
// AI soft-locks under chaos rules, demo-mode stalls, restore-on-AI-turn,
// and stale AI moves leaking into the next round.

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const FakeTimers = require('@sinonjs/fake-timers');

const ROOT = __dirname;
// Same files, same order as the page loads them
const SCRIPTS = [...fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  .matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);

// Universal no-op stub: any property access or call returns another stub.
// Stands in for AudioContext and canvas 2D contexts, which jsdom lacks.
function stub() {
  return new Proxy(function () {}, {
    get: (_t, k) => (k === 'currentTime' ? 0 : k === Symbol.toPrimitive ? () => 0 : stub()),
    apply: () => stub(),
    construct: () => stub(),
  });
}

// Tests start as a returning 2-player user unless they pass their own prefs
// (a brand-new visitor starts vs Easy AI; see the "First visit" test).
function bootPage({ storage = {}, audioContext = null, firstVisit = false } = {}) {
  if (!firstVisit && !('ehttt' in storage)) storage = { ehttt: { key: 'egypt-hindu' }, ...storage };
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
    .replace(/<script[\s\S]*?<\/script>/g, '');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/.test(e.message)) errors.push(e); });
  const dom = new JSDOM(html, {
    url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
  });
  const w = dom.window;
  const clock = FakeTimers.withGlobal(w).install({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
             'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  w.AudioContext = audioContext || stub();
  w.HTMLCanvasElement.prototype.getContext = () => stub();
  w.navigator.vibrate = () => true;
  for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, JSON.stringify(v));

  let random = 0.5;
  w.Math.random = () => random;

  const inject = code => {
    const el = w.document.createElement('script');
    el.textContent = code;
    w.document.body.appendChild(el);
  };
  for (const f of SCRIPTS) inject(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  // Expose script-scoped `let` state to the test.
  inject(`window.__t = {
    get state() { return gameState; },
    get chaosState() { return chaosState; },
    setChaosEnabled(ids) { chaosEnabled = new Set(ids); },
  };`);

  const $ = id => w.document.getElementById(id);
  return {
    w, clock, errors, $,
    t: w.__t,
    setRandom: r => { random = r; },
    clickCell: i => $('board').children[i].click(),
    key: code => w.document.dispatchEvent(new w.KeyboardEvent('keydown', { code, bubbles: true })),
    pieces: player => w.__t.state.board.filter(v => v === player).length,
  };
}

const INTRO_MS = 4100;   // intro overlay auto-dismiss
const CHAOS_MS = 4700;   // chaos rules overlay auto-dismiss

let page;
afterEach(() => {
  expect(page.errors).toEqual([]);
  page.clock.uninstall();
  page.w.close();
});

test('Holy Ground: AI does not stall when its preferred cell is forbidden', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.5);                     // randInt(9) → 4: holy cell is the center
  page.t.setChaosEnabled(['holy-ground']);
  page.$('mode-hard').click();
  page.$('btn-chaos').click();
  page.clock.tick(CHAOS_MS);
  expect(page.t.chaosState.holyCell).toBe(4);

  page.clickCell(0);                       // Egypt takes a corner; best reply is the (forbidden) center
  page.clock.tick(1000);

  expect(page.pieces('hindu')).toBe(1);
  expect(page.t.state.board[4]).toBeNull();
  expect(page.t.state.currentPlayer).toBe('egypt');
});

test('Demo mode + chaos: Egypt still moves after the chaos overlay closes', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.t.setChaosEnabled(['solar-flare']);
  page.$('btn-chaos').click();
  page.clock.tick(CHAOS_MS);

  page.$('btn-spectator').click();         // new round, Egypt (AI) to start
  expect(page.t.state.currentPlayer).toBe('egypt');
  page.clock.tick(CHAOS_MS + 1500);

  expect(page.pieces('egypt')).toBeGreaterThanOrEqual(1);
});

test('Restoring a game saved on the AI turn resumes the AI', () => {
  page = bootPage({
    storage: {
      'ehttt': { key: 'egypt-hindu', mode: 'hard' },
      'ehttt-game': {
        board: ['egypt', null, null, null, null, null, null, null, null],
        currentPlayer: 'hindu', scores: { egypt: 0, hindu: 0, draws: 0 },
        cosmicAngle: 0, moveLog: [], lastPlacedCell: 0,
      },
    },
  });
  page.clock.tick(INTRO_MS);
  page.$('restore-yes').click();
  page.clock.tick(1000);

  expect(page.pieces('hindu')).toBe(1);
  expect(page.t.state.currentPlayer).toBe('egypt');
});

test('New round while the AI is thinking: the pending AI move is discarded', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.$('mode-hard').click();

  page.clickCell(0);                       // AI now "ponders"
  page.clock.tick(100);
  page.key('KeyN');                        // new round; 0 games played → Egypt starts
  page.clock.tick(1000);

  expect(page.t.state.board.every(v => v === null)).toBe(true);
  expect(page.t.state.currentPlayer).toBe('egypt');
  page.clickCell(4);                       // human can play normally
  expect(page.t.state.board[4]).toBe('egypt');
});

// ─── Undo, overlays, shortcuts, replay ────────────────────────────────────────

// Two-player game where Egypt wins the top row: E0 H3 E1 H4 E2
function playEgyptTopRowWin(p) {
  [0, 3, 1, 4, 2].forEach(i => p.clickCell(i));
  expect(p.t.state.gameOver).toBe(true);
}

test('Undo after a win takes back the score and all-time stats', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  playEgyptTopRowWin(page);
  const stats = () => JSON.parse(page.w.localStorage.getItem('ehttt-stats') || '{}');
  expect(page.t.state.scores.egypt).toBe(1);
  const winsAfter = stats().egypt;

  page.key('KeyU');
  page.clock.tick(2000);

  expect(page.t.state.gameOver).toBe(false);
  expect(page.t.state.scores.egypt).toBe(0);
  expect(page.$('score-egypt').textContent).toBe('0');
  expect(stats().egypt || 0).toBe(winsAfter - 1);
  expect(page.t.state.board[2]).toBeNull();
  expect(page.$('win-seal').classList.contains('visible')).toBe(false);

  page.clickCell(2);                       // winning again counts once, not twice
  expect(page.t.state.scores.egypt).toBe(1);
});

test('Undo removes the undone moves from the move log', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.clickCell(0);
  page.clickCell(4);
  page.key('KeyU');
  expect(page.w.eval('moveLog.length')).toBe(1);
});

test('Starting a new round right after a win does not pop the win seal over it', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  playEgyptTopRowWin(page);
  page.clock.tick(100);
  page.key('KeyN');
  page.clock.tick(3000);

  expect(page.$('win-seal').classList.contains('visible')).toBe(false);
  expect(page.t.state.gameOver).toBe(false);
});

test('Escape closes the win seal', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  playEgyptTopRowWin(page);
  page.clock.tick(1500);
  expect(page.$('win-seal').classList.contains('visible')).toBe(true);
  page.key('Escape');
  expect(page.$('win-seal').classList.contains('visible')).toBe(false);
});

test('Typing in a player-name field does not trigger shortcuts', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const name = page.$('name-egypt');
  name.focus();
  for (const code of ['KeyS', 'KeyN', 'Digit5', 'KeyM']) {
    name.dispatchEvent(new page.w.KeyboardEvent('keydown', { code, bubbles: true }));
  }
  expect(page.t.state.board.every(v => v === null)).toBe(true);
  expect(page.$('btn-spectator').classList.contains('on')).toBe(false);
});

test('New round during a replay stops the replay', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  playEgyptTopRowWin(page);
  page.key('Escape');
  page.key('KeyR');
  page.clock.tick(400);
  page.key('KeyN');
  page.clock.tick(600);                    // a still-running replay would redraw the board here

  const starter = page.t.state.currentPlayer;   // India opens round 2
  page.clickCell(4);
  expect(page.t.state.board[4]).toBe(starter);
  page.clock.tick(5000);
  expect(page.$('status').textContent).not.toMatch(/Replay/);
  expect(page.$('board').querySelectorAll('.win-cell').length).toBe(0);
});

// ─── Achievements and names ───────────────────────────────────────────────────

test('Achievements unlock only for the human player', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const ach = () => JSON.parse(page.w.localStorage.getItem('ehttt-ach') || '{}');

  page.w.eval("aiMode = 'hard'; checkAchievements('hindu');");
  expect(ach()['first-win']).toBeUndefined();

  page.w.eval("spectatorMode = true; checkAchievements('egypt'); spectatorMode = false;");
  expect(ach()['first-win']).toBeUndefined();

  page.w.eval("checkAchievements('egypt');");
  expect(ach()['first-win']).toBeDefined();
});

test('Custom player names are used in the turn label after reload', () => {
  page = bootPage({ storage: { 'ehttt': { key: 'egypt-hindu', name1: 'Cleo' } } });
  page.clock.tick(INTRO_MS);
  expect(page.$('status').textContent).toMatch(/^Cleo's turn/);
});

test('Demo games do not count in all-time stats', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  const stats = () => JSON.parse(page.w.localStorage.getItem('ehttt-stats') || '{}');

  page.$('mode-hard').click();
  page.clickCell(0);
  page.clock.tick(1000);                   // AI replies
  expect(page.pieces('hindu')).toBe(1);

  page.$('btn-spectator').click();
  page.clock.tick(30000);                  // several AI-vs-AI games
  expect(page.w.eval('gameState.scores.draws')).toBeGreaterThan(0);
  expect(stats().gamesPlayed).toBeUndefined();
  expect(stats().cellFreq).toBeUndefined();   // the cell heatmap is no longer tracked
});

// ─── Round-scoped timers ──────────────────────────────────────────────────────

test('A quip from the previous round does not overwrite the new round status', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.1);                     // < 0.15 → a quip replaces the status for 1.7 s
  page.clickCell(0);
  expect(page.$('status').textContent).toMatch(/^💬/);
  page.key('KeyN');                        // Egypt starts again (0 games finished)
  page.clock.tick(2000);
  expect(page.$('status').textContent).toMatch(/^Egypt's turn/);
});

test('A newer toast is not hidden early by an older toast timer', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const toast = page.$('chaos-event');
  page.w.eval("showChaosEvent('first', 2600)");
  page.clock.tick(2000);
  page.w.eval("showChaosEvent('second', 2600)");
  page.clock.tick(1000);                   // first toast's timer has expired by now
  expect(toast.textContent).toBe('second');
  expect(toast.classList.contains('visible')).toBe(true);
});

// ─── Audio ────────────────────────────────────────────────────────────────────

test('Saved volume does not create a suspended AudioContext; first click resumes it', () => {
  const log = { created: 0, resumed: 0 };
  // Mimics browser autoplay policy: contexts start suspended until resume().
  const FakeAudioContext = function () {
    log.created++;
    const ctx = stub();
    let state = 'suspended';
    return new Proxy(ctx, {
      get: (t, k) => k === 'state' ? state
        : k === 'resume' ? () => { log.resumed++; state = 'running'; return Promise.resolve(); }
        : t[k],
    });
  };
  page = bootPage({
    storage: { 'ehttt': { key: 'egypt-hindu', volSfx: 0.4, volMusic: 0.3 } },
    audioContext: FakeAudioContext,
  });
  page.clock.tick(INTRO_MS);
  expect(log.created).toBe(0);             // restoring prefs must not create it

  page.clickCell(0);                       // placement sound → context created in a gesture
  expect(log.created).toBe(1);
  expect(log.resumed).toBe(1);
});

// ─── Accessibility ────────────────────────────────────────────────────────────

test('Board cells are labelled buttons with visible coordinates', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const cell = i => page.$('board').children[i];
  expect(page.$('board').getAttribute('role')).toBe('group');
  expect(cell(0).getAttribute('role')).toBe('button');
  expect(cell(0).getAttribute('aria-label')).toBe('A1, empty');

  page.clickCell(0);                       // Egypt at A1
  expect(cell(0).getAttribute('aria-label')).toBe('A1, Egypt');
});

test('Toggle buttons expose their state via aria-pressed', async () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const pressed = id => page.$(id).getAttribute('aria-pressed');
  expect(pressed('mode-2p')).toBe('true');
  expect(pressed('mode-hard')).toBe('false');
  expect(pressed('btn-chaos')).toBe('false');
  expect(page.$('btn-install').hasAttribute('aria-pressed')).toBe(false);

  page.$('mode-hard').click();
  page.$('btn-chaos').click();
  await Promise.resolve();                 // MutationObserver callbacks are microtasks
  expect(pressed('mode-hard')).toBe('true');
  expect(pressed('mode-2p')).toBe('false');
  expect(pressed('btn-chaos')).toBe('true');
});

test('Dialogs: inert while closed, take focus when opened, return it on close', async () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const lore = page.$('lore-modal');
  expect(lore.getAttribute('role')).toBe('dialog');
  expect(lore.hasAttribute('inert')).toBe(true);

  const opener = page.$('btn-lore');
  opener.focus();
  opener.click();
  await Promise.resolve();
  expect(lore.hasAttribute('inert')).toBe(false);
  expect(lore.contains(page.w.document.activeElement)).toBe(true);

  page.key('Escape');                      // Escape now closes the Lore modal too
  await Promise.resolve();
  expect(lore.classList.contains('visible')).toBe(false);
  expect(lore.hasAttribute('inert')).toBe(true);
  expect(page.w.document.activeElement).toBe(opener);
});

// ─── Full-review fixes ────────────────────────────────────────────────────────

test('Cursed Skip swallows the skipped turn and hands it back', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.t.setChaosEnabled(['cursed-skip']);
  page.$('btn-chaos').click();
  page.clock.tick(CHAOS_MS);

  page.setRandom(0.1);                     // < 0.18 → India's next turn will be skipped
  page.clickCell(0);
  page.setRandom(0.9);
  page.clickCell(4);                       // India's move is swallowed by the skip

  expect(page.t.state.board[4]).toBeNull();
  expect(page.t.state.currentPlayer).toBe('egypt');
  expect(page.$('board').children[0].getAttribute('aria-label')).toBe('A1, Egypt');
});

test('A hint followed by a quick move does not restore the old status text', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.clickCell(0);
  page.$('btn-hint').click();              // India's hint
  page.clickCell(4);                       // India moves before the hint expires
  page.clock.tick(2000);

  expect(page.t.state.currentPlayer).toBe('egypt');
  expect(page.$('status').textContent).toMatch(/^Egypt's turn/);
});

test('Restore brings back the replay log and drops undo history of the replaced board', () => {
  page = bootPage({
    storage: {
      'ehttt-game': {
        board: ['egypt', null, null, null, 'hindu', null, null, null, null],
        currentPlayer: 'egypt', scores: { egypt: 0, hindu: 0, draws: 0 }, cosmicAngle: 0,
        moveLog: [{ player: 'egypt', pos: 'A1', turn: 1, quality: 'best' },
                  { player: 'hindu', pos: 'B2', turn: 2, quality: 'best' }],
        gameLog: [['egypt', null, null, null, null, null, null, null, null],
                  ['egypt', null, null, null, 'hindu', null, null, null, null]],
        lastPlacedCell: 4,
      },
    },
  });
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.clickCell(8);                       // a move on the fresh board before restoring
  page.$('restore-yes').click();

  expect(page.w.eval('gameLog.length')).toBe(2);
  expect(page.t.state.history).toEqual([]);
  expect(page.$('btn-undo').disabled).toBe(true);
});

test('Demo mode: games are not auto-saved and undo is disabled', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.$('btn-spectator').click();
  page.clock.tick(1500);
  expect(page.pieces('egypt')).toBeGreaterThanOrEqual(1);
  expect(page.w.localStorage.getItem('ehttt-game')).toBeNull();

  const before = [...page.t.state.board];
  page.key('KeyU');
  expect(page.t.state.board).toEqual(before);
  expect(page.$('btn-undo').disabled).toBe(true);
});

test('Switching theme: the demo AI waits for the intro to be dismissed', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.$('btn-spectator').click();
  page.w.document.querySelector('.theme-btn[data-theme="classic"]').click();
  page.clock.tick(2000);                   // intro still up
  expect(page.pieces('egypt')).toBe(0);
  page.clock.tick(INTRO_MS);
  expect(page.pieces('egypt')).toBeGreaterThanOrEqual(1);
});

// ─── Review follow-ups ────────────────────────────────────────────────────────

test('Move quality: a slower win is "fine", throwing away a win is a "blunder"', () => {
  page = bootPage();
  const q = i => page.w.eval(`computeMoveDetails(['hindu',null,null,null,'hindu','egypt','egypt',null,null], 'hindu', ${i}).quality`);
  expect(q(8)).toBe('best');               // wins now
  expect(q(1)).toBe('fine');               // fork: still wins, just later
  expect(q(3)).toBe('blunder');            // gives up the forced win
});

test('Holy Ground: no threat highlight on the forbidden cell', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.5);                     // holy cell = 4
  page.t.setChaosEnabled(['holy-ground']);
  page.$('btn-chaos').click();
  page.clock.tick(CHAOS_MS);
  [0, 1, 8].forEach(i => page.clickCell(i));   // Egypt has 0 and 8; 4 would complete the diagonal

  const center = page.$('board').children[4];
  expect(center.classList.contains('threat-egypt')).toBe(false);
});

test('Undoing a win also cancels its pending rank-up / milestone toasts', () => {
  page = bootPage({ storage: { 'ehttt-stats': { egypt: 4, gamesPlayed: 4 } } });  // next win → Strategist + 5-win milestone
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  playEgyptTopRowWin(page);
  page.clock.tick(100);
  page.key('KeyU');
  const seen = [];
  for (let t = 0; t < 4000; t += 100) { page.clock.tick(100); seen.push(page.$('chaos-event').textContent); }
  expect(seen.some(x => /RANKS UP|Victories/.test(x))).toBe(false);
});

test('Custom names survive a second reload and a theme switch, and show everywhere', () => {
  page = bootPage({ storage: { 'ehttt': { key: 'egypt-hindu', name1: 'Cleo' } } });
  // Prefs as saved after the first reload
  expect(JSON.parse(page.w.localStorage.getItem('ehttt')).name1).toBe('Cleo');
  expect(page.$('intro-name1').textContent).toBe('CLEO');
  page.clock.tick(INTRO_MS);

  page.w.document.querySelector('.theme-btn[data-theme="classic"]').click();
  page.clock.tick(INTRO_MS);
  expect(page.$('name-egypt').textContent).toBe('Cleo');
  expect(page.$('status').textContent).toMatch(/^Cleo's turn/);
  expect(page.$('name-hindu').textContent).toBe(page.w.eval("THEMES.classic.players.hindu.name"));

  page.$('btn-stats').click();
  expect(page.$('stats-grid').textContent).toContain('CLEO WINS');
});

test('Custom names are escaped where HTML is built', () => {
  page = bootPage({ storage: { 'ehttt': { key: 'egypt-hindu', mode: 'hard', name2: '<img src=x>' } } });
  page.clock.tick(INTRO_MS);
  page.$('btn-stats').click();
  expect(page.$('stats-grid').querySelector('img')).toBeNull();
  expect(page.$('stats-grid').textContent).toContain('<IMG SRC=X> WINS');

  page.clickCell(0);                       // AI "ponders" with the custom name
  expect(page.$('status').querySelector('img')).toBeNull();
  expect(page.$('status').textContent).toMatch(/^<img src=x> ponders/);
});

test('Renaming to the theme name (or blank) goes back to the theme default', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const el = page.$('name-egypt');
  el.textContent = '  Ramses  ';
  el.dispatchEvent(new page.w.FocusEvent('blur'));
  expect(el.textContent).toBe('Ramses');
  el.textContent = '';
  el.dispatchEvent(new page.w.FocusEvent('blur'));
  expect(el.textContent).toBe('Egypt');
  expect(JSON.parse(page.w.localStorage.getItem('ehttt')).name1).toBe('');
});

test('Restoring a chaos game brings back its rules, used rules and streaks', () => {
  page = bootPage({
    storage: {
      'ehttt': { key: 'egypt-hindu', chaos: true },
      'ehttt-game': {
        board: ['egypt', null, null, null, 'hindu', null, null, null, null],
        currentPlayer: 'egypt', scores: { egypt: 2, hindu: 0, draws: 0 }, cosmicAngle: 0,
        moveLog: [], lastPlacedCell: 4,
        streaks: { egypt: 2, hindu: 0 }, lastWinner: 'egypt',
        chaosRules: ['smite', 'holy-ground', 'treachery'],   // treachery was removed: ignored
        chaosState: { holyCell: 8, smiteUsed: true },
        chaosLog: [{ icon: '⚡', name: 'Smite' }],
      },
    },
  });
  page.clock.tick(CHAOS_MS);
  page.$('restore-yes').click();

  expect(page.w.eval('activeChaosRules.map(r => r.id).sort()')).toEqual(['holy-ground', 'smite']);
  expect(page.t.chaosState.holyCell).toBe(8);
  expect(page.$('chaos-chip-smite').classList.contains('used')).toBe(true);
  expect(page.$('chaos-chip-holy-ground').classList.contains('used')).toBe(false);
  expect(page.t.state.streaks.egypt).toBe(2);
  expect(page.$('streak-egypt').classList.contains('visible')).toBe(true);
  page.clickCell(8);                       // still Holy Ground
  expect(page.t.state.board[8]).toBeNull();
});

test('Swipes on the board: diagonal drags and short downward drags do nothing', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.clickCell(0);
  const wrap = page.w.document.querySelector('.board-wrapper');
  const swipe = (dx, dy) => {
    const t = (x, y) => [{ clientX: x, clientY: y }];
    const ev = (type, x, y) => { const e = new page.w.Event(type, { bubbles: true }); e.changedTouches = t(x, y); wrap.dispatchEvent(e); };
    ev('touchstart', 100, 100); ev('touchend', 100 + dx, 100 + dy);
  };
  const music = () => page.w.eval('musicPlaying');
  const before = music();
  swipe(0, 80);                            // page-scroll-sized drag
  expect(music()).toBe(before);
  swipe(70, 60);                           // diagonal: not a new round
  expect(page.t.state.board[0]).toBe('egypt');
  swipe(0, 160);                           // long swipe down → music
  expect(music()).toBe(!before);
  swipe(-120, 5);                          // swipe left → undo
  expect(page.t.state.board[0]).toBeNull();
});

test('Service worker caches every script the page loads', () => {
  page = bootPage();
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  SCRIPTS.forEach(f => expect(sw).toContain(`'${f}'`));
});

test('Old saved settings for removed fun modes (Cosmic, Storm, Fog, Timed) are ignored', () => {
  page = bootPage({ storage: { 'ehttt': { key: 'egypt-hindu', cosmic: true, sand: true, fog: true, timerSecs: 5 } } });
  page.clock.tick(INTRO_MS);
  for (const id of ['btn-cosmic', 'btn-sandstorm', 'btn-fog', 'btn-timed', 'timer-secs', 'timer-wrap']) {
    expect(page.$(id)).toBeNull();
  }
  page.clickCell(0);
  expect(page.$('board').children[0].getAttribute('aria-label')).toBe('A1, Egypt');   // not hidden
  expect(page.$('board').style.transform).toBe('');                                  // not rotated
  page.clock.tick(20000);                                                            // no timer fires a move
  expect(page.t.state.board.filter(v => v).length).toBe(1);
});

// ─── Trim step 2: strategy layer ──────────────────────────────────────────────

test('A mistake gets no ✗ badge and no blunder pop-up; a best move gets a ✓', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.clickCell(4);                       // Egypt takes the centre (best)
  page.clock.tick(100);                    // the ✓ appears just after the move
  expect(page.$('board').children[4].querySelector('.move-badge').textContent).toBe('✓');
  page.clickCell(1);                       // India answers on an edge: loses with best play
  expect(page.w.eval("moveLog[1].quality")).toBe('blunder');
  page.clock.tick(500);
  const cell = page.$('board').children[1];
  expect(cell.querySelector('.cell-quality-badge, .move-badge')).toBeNull();
  expect(page.$('chaos-event').textContent).not.toMatch(/Blunder/);
});

test('⋯ More opens a menu, closes on Escape, and its items still work', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const more = page.$('btn-more'), menu = page.$('more-menu');
  expect(menu.hidden).toBe(true);
  more.click();
  expect(menu.hidden).toBe(false);
  expect(more.getAttribute('aria-expanded')).toBe('true');
  page.key('Escape');
  expect(menu.hidden).toBe(true);
  expect(more.getAttribute('aria-expanded')).toBe('false');

  more.click();
  page.$('btn-spectator').click();         // choosing an item closes the menu
  expect(menu.hidden).toBe(true);
  expect(page.$('btn-spectator').textContent).toBe('⏹ Stop demo');
  expect(more.classList.contains('on')).toBe(true);   // demo running is visible on ⋯ More
  page.$('btn-spectator').click();
  expect(more.classList.contains('on')).toBe(false);
});

test('Moves & analysis is available mid-game and lists the moves', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.clickCell(0);
  page.clickCell(4);
  page.$('btn-analysis').click();
  expect(page.$('analysis-modal').classList.contains('visible')).toBe(true);
  expect(page.$('analysis-list').querySelectorAll('.analysis-entry').length).toBe(2);
  expect(page.$('btn-copy-moves')).not.toBeNull();
  for (const id of ['btn-log', 'move-log-panel', 'eval-bar']) expect(page.$(id)).toBeNull();
});

// ─── Trim step 3: look and progression ────────────────────────────────────────

test('Only Free Play and Best of 3 remain; an old Best of 7 setting becomes Best of 3', () => {
  page = bootPage({ storage: { 'ehttt': { key: 'egypt-hindu', match: 7 } } });
  page.clock.tick(INTRO_MS);
  const opts = [...page.w.document.querySelectorAll('.match-btn')].map(b => b.dataset.match);
  expect(opts).toEqual(['0', '3']);
  expect(page.w.eval('matchTarget')).toBe(3);
  expect(page.w.document.querySelector('.match-btn.active').dataset.match).toBe('3');
  expect(page.w.document.querySelector('.skin-row, .skin-btn')).toBeNull();
});

test('Stats panel drops the Player-1 win rate and the heatmap', () => {
  page = bootPage({ storage: { 'ehttt-stats': { gamesPlayed: 4, egypt: 3, hindu: 1, draws: 0, longestStreak: 2,
    recentGames: ['egypt', 'hindu', 'egypt', 'egypt'], cellFreq: [5, 0, 0, 0, 9, 0, 0, 0, 1] } } });
  page.clock.tick(INTRO_MS);
  page.$('btn-stats').click();
  const text = page.$('stats-modal').textContent;
  expect(text).not.toMatch(/WIN RATE|FAV CELL|HOT SPOTS/);
  expect(text).toMatch(/BEST STREAK/);
  expect(page.w.document.querySelectorAll('.recent-dot').length).toBe(4);
});

test('Achievements: 13 remain; earlier unlocks of removed ones are simply not counted', () => {
  page = bootPage({ storage: { 'ehttt-ach': { 'night-owl': 1, 'comeback': 1, 'first-win': 1 } } });
  page.clock.tick(INTRO_MS);
  expect(page.w.eval('ACHIEVEMENTS.length')).toBe(13);
  page.$('btn-achievements').click();
  expect(page.$('achievements-count').textContent).toBe('1 / 13 Unlocked');
});

test('Match Master unlocks by winning a Best of 3', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  page.w.document.querySelector('.match-btn[data-match="3"]').click();
  for (let round = 0; round < 2; round++) {
    page.clock.tick(INTRO_MS);
    if (page.t.state.currentPlayer !== 'egypt') page.clickCell(8);   // India opens elsewhere
    for (const [e, h] of [[0, 3], [1, 4]]) { page.clickCell(e); page.clickCell(h); }
    page.clickCell(2);                       // Egypt completes the top row
    expect(page.t.state.gameOver).toBe(true);
    if (round === 0) page.$('btn-restart').click();
  }
  expect(JSON.parse(page.w.localStorage.getItem('ehttt-ach'))['match-master']).toBeTruthy();
});

// ─── Trim step 4: defaults and lore ───────────────────────────────────────────

test('First visit starts vs Easy AI; a returning 2-player user stays in 2 Players', () => {
  page = bootPage({ firstVisit: true });
  page.clock.tick(INTRO_MS);
  expect(page.w.eval('aiMode')).toBe('easy');
  expect(page.$('mode-easy').classList.contains('active')).toBe(true);
  page.setRandom(0.9);
  page.clickCell(4);
  page.clock.tick(1500);                   // the Easy AI replies
  expect(page.pieces('hindu')).toBe(1);
  page.clock.uninstall(); page.w.close();

  page = bootPage({ storage: { ehttt: { key: 'egypt-hindu', mode: null } } });
  page.clock.tick(INTRO_MS);
  expect(page.w.eval('aiMode')).toBeNull();
  expect(page.$('mode-2p').classList.contains('active')).toBe(true);
});

test('The win screen shows a lore fact from the current theme', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.setRandom(0.9);
  for (const c of [0, 3, 1, 4, 2]) page.clickCell(c);   // Egypt wins the top row
  page.clock.tick(1500);
  expect(page.$('win-seal').classList.contains('visible')).toBe(true);
  const facts = page.w.eval('currentTheme.loreFacts');
  const lore = page.$('win-seal-lore').textContent;
  expect(lore.startsWith('📜 ')).toBe(true);
  expect(facts).toContain(lore.slice(3));
  expect(page.$('lore-toast')).toBeNull();  // the old random lore pop-up is gone
  expect(page.$('chaos-event').classList.contains('visible')).toBe(false);   // nothing covers the card
});

// ── Review fixes, 2026-12-31 ─────────────────────────────────────────────

test('The chosen Chaos rules survive a reload', () => {
  const chaosRules = ['smite', 'blessing', 'wild-turn'];
  page = bootPage({ storage: { ehttt: { key: 'egypt-hindu', chaosRules } } });
  expect(JSON.parse(page.w.localStorage.getItem('ehttt')).chaosRules).toEqual(chaosRules);
});

test('Asking for a hint twice does not leave the hint text in the status bar', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const before = page.$('status').textContent;
  page.$('btn-hint').click();
  page.clock.tick(500);
  page.$('btn-hint').click();
  page.clock.tick(5000);
  expect(page.$('status').textContent).toBe(before);
});

test('Keyboard focus stays on the board after placing a piece, and can cross taken cells', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  const press = key => page.w.document.activeElement
    .dispatchEvent(new page.w.KeyboardEvent('keydown', { key, bubbles: true }));
  const focused = () => [...page.$('board').children].indexOf(page.w.document.activeElement);
  page.$('board').children[4].focus();
  press('Enter');
  expect(page.t.state.board[4]).toBe('egypt');
  expect(focused()).toBe(4);
  press('ArrowRight');
  press('ArrowLeft');
  expect(focused()).toBe(4);
});

test('Browser shortcuts (Ctrl/Cmd/Alt) do not trigger game shortcuts', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.clickCell(0);
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
    for (const code of ['KeyS', 'KeyN', 'Digit2']) {
      page.w.document.dispatchEvent(new page.w.KeyboardEvent('keydown', { code, [mod]: true, bubbles: true }));
    }
  }
  expect(page.$('btn-spectator').textContent).not.toMatch(/Stop/);
  expect(page.t.state.board.filter(Boolean)).toEqual(['egypt']);
});

test('Number keys do not play behind an open panel', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  for (const id of ['btn-stats', 'btn-lore', 'btn-achievements', 'btn-analysis']) {
    page.$(id).click();
    page.key('Digit1');
    expect(page.pieces('egypt')).toBe(0);
    page.key('Escape');
  }
  page.key('Digit1');
  expect(page.pieces('egypt')).toBe(1);
});

test('C opens the Chaos rule picker with its rules in it', () => {
  page = bootPage({ storage: { ehttt: { key: 'egypt-hindu', chaos: true } } });
  page.clock.tick(INTRO_MS + CHAOS_MS);
  page.key('KeyC');
  expect(page.$('chaos-config-panel').querySelectorAll('.chaos-rule-toggle')).toHaveLength(9);
});

test('Picking a mode during the demo ends the demo', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.$('btn-spectator').click();
  page.$('mode-2p').click();
  page.clock.tick(4000);
  expect(page.$('btn-spectator').textContent).toMatch(/Demo/);
  expect(page.t.state.board.every(v => v === null)).toBe(true);
  page.clickCell(0);
  expect(page.pieces('egypt')).toBe(1);
});

test('Undoing a move that fired a Chaos rule un-dims its chip', () => {
  page = bootPage();
  page.clock.tick(INTRO_MS);
  page.t.setChaosEnabled(['solar-flare']);
  page.setRandom(0.9);
  page.$('btn-chaos').click();
  page.clock.tick(CHAOS_MS);
  page.setRandom(0.1);
  page.clickCell(0);
  const used = () => page.$('chaos-chip-solar-flare').classList.contains('used');
  expect(used()).toBe(true);
  page.$('btn-undo').click();
  expect(used()).toBe(false);
});

test('Tips match the game: 9 Chaos rules, Best of 3 only', () => {
  page = bootPage();
  const data = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
  expect(data).toMatch(/Chaos mode has 9 wild rules/);
  expect(data).not.toMatch(/3 \/ 5 \/ 7/);
});

test('<body> has no background of its own, so the papyrus layer behind it shows', () => {
  page = bootPage();
  const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const bodyRules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(m => m[1].split(',').some(s => s.trim() === 'body'));
  expect(bodyRules.length).toBeGreaterThan(0);
  bodyRules.forEach(m => expect(m[2]).not.toMatch(/background/));
});

test('The board comes before the mode, match, theme and fun buttons', () => {
  page = bootPage();
  const board = page.$('board');
  for (const sel of ['.mode-row', '.match-row', '.theme-row', '.fun-row']) {
    const after = board.compareDocumentPosition(page.w.document.querySelector(sel)) & 4;   // DOCUMENT_POSITION_FOLLOWING
    expect([sel, after]).toEqual([sel, 4]);
  }
});

test('Dragon and Phoenix text does not contradict the lore (no fire-breathing, no rising from flames)', () => {
  page = bootPage();
  const data = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
  const theme = data.slice(data.indexOf("'dragon-phoenix': {"), data.indexOf("'samurai-ninja': {"));
  expect(theme).not.toMatch(/flame|breathes fire|sacred fire/i);
});
