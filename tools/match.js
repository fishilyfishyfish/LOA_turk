#!/usr/bin/env node
// Plays two versions of engine.js against each other and reports wins, draws, losses and the Elo difference.
// Usage: node tools/match.js --help. Needs only Node and git; the game page never loads this file.
"use strict";
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const { execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");

const PASS = 8191, CAPTURE = 4096, MAX_PLIES = 400;

/* ---------------- referee ----------------
   Its own small copy of the rules, so a version with broken move generation is caught instead of trusted.
   Endings are the page's (replay() in index.html): two passes in a row or a third repetition is a draw. */
const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
const on = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;
class Game {
  constructor() {
    this.b = new Array(64).fill(0);
    for (let i = 1; i <= 6; i++) { this.b[i] = this.b[56 + i] = 1; this.b[i * 8] = this.b[i * 8 + 7] = 2; }
    this.stm = 1; this.moves = []; this.passes = 0; this.over = false; this.winner = 0; this.end = "";
    this.seen = new Map([[this.key(), 1]]);
  }
  key() { return this.b.join("") + this.stm; }
  legal() {
    const out = [], b = this.b, me = this.stm;
    for (let s = 0; s < 64; s++) {
      if (b[s] !== me) continue;
      const r = s >> 3, c = s & 7;
      for (const [dr, dc] of DIRS) {
        let k = 1; // pieces on this line, this one included
        for (const g of [1, -1]) for (let i = 1; on(r + g * i * dr, c + g * i * dc); i++) if (b[(r + g * i * dr) * 8 + c + g * i * dc]) k++;
        for (const g of [1, -1]) {
          const tr = r + g * k * dr, tc = c + g * k * dc;
          if (!on(tr, tc) || b[tr * 8 + tc] === me) continue;
          let clear = true;
          for (let i = 1; i < k; i++) if (b[(r + g * i * dr) * 8 + c + g * i * dc] === 3 - me) clear = false;
          if (clear) out.push(s | ((tr * 8 + tc) << 6) | (b[tr * 8 + tc] ? CAPTURE : 0));
        }
      }
    }
    return out;
  }
  connected(side) {
    const all = [];
    for (let s = 0; s < 64; s++) if (this.b[s] === side) all.push(s);
    const seen = new Set(all.slice(0, 1)), todo = [...seen];
    while (todo.length) {
      const s = todo.pop();
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const r = (s >> 3) + dr, c = (s & 7) + dc, t = r * 8 + c;
        if (on(r, c) && this.b[t] === side && !seen.has(t)) { seen.add(t); todo.push(t); }
      }
    }
    return seen.size === all.length;
  }
  finish(winner, end) { this.over = true; this.winner = winner; this.end = end; }
  play(m) {
    const me = this.stm;
    this.moves.push(m); this.stm = 3 - me;
    if (m === PASS) { if (++this.passes >= 2) return this.finish(0, "pass"); }
    else {
      this.passes = 0;
      this.b[(m >> 6) & 63] = me; this.b[m & 63] = 0;
      const mine = this.connected(me), theirs = (m & CAPTURE) !== 0 && this.connected(3 - me);
      if (mine || theirs) return this.finish(mine && theirs ? 0 : mine ? me : 3 - me, "connect");
    }
    const k = this.key(), n = (this.seen.get(k) || 0) + 1;
    this.seen.set(k, n);
    if (n >= 3) this.finish(0, "repetition");
    else if (this.moves.length >= MAX_PLIES) this.finish(0, "length");
  }
}
function replayed(moves) { const g = new Game(); for (const m of moves) g.play(m); return g; }

/* ---------------- openings: a few random moves from the start, each position used once ---------------- */
function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// the side to move could connect at once: not a game worth playing
const winsNow = (g) => g.legal().some((m) => { const h = replayed(g.moves.concat(m)); return h.over && h.winner === g.stm; });
function makeOpenings(count, plies, seed) {
  const rand = rng(seed), used = new Set(), out = [];
  for (let tries = 0; out.length < count; tries++) {
    if (tries > count * 50 + 1000) throw new Error(`무작위 ${plies}수로는 서로 다른 시작 국면 ${count}개를 못 만든다. --plies를 늘려라.`);
    const g = new Game();
    while (!g.over && g.moves.length < plies) { const l = g.legal(); g.play(l.length ? l[Math.floor(rand() * l.length)] : PASS); }
    if (g.over || used.has(g.key()) || winsNow(g)) continue;
    used.add(g.key()); out.push(g.moves);
  }
  return out;
}

/* ---------------- one thread: plays whole pairs ---------------- */
function loadEngine(src) {
  const { LoaEngine, TUNED_WEIGHTS } = new Function(src + "\n;return { LoaEngine, TUNED_WEIGHTS };")();
  const e = LoaEngine({ ttBits: 20 }); // same table size and weights as the page's worker
  e.setWeights(TUNED_WEIGHTS);
  return e;
}
function playGame(engines, blackIs, opening, limit, use) {
  const g = replayed(opening);
  const fresh = [true, true];
  for (const e of engines) e.ttClear();
  while (!g.over) {
    const legal = g.legal();
    if (!legal.length) { g.play(PASS); continue; }
    const who = g.stm === 1 ? blackIs : 1 - blackIs, e = engines[who];
    e.setStart();
    for (const m of g.moves) e.play(m);
    // move ordering history carries over within a game, as on the page, but not between games
    const info = e.think(Object.assign({ keepHistory: !fresh[who] }, limit));
    fresh[who] = false;
    if (!legal.includes(info.move)) throw new Error(`${"AB"[who]}가 둘 수 없는 수를 뒀다: ${info.move} (기보 ${g.moves.join(" ")})`);
    if (info.nodes) { const u = use[who]; u.moves++; u.depth += info.depth; u.nodes += info.nodes; u.ms += info.ms; }
    g.play(info.move);
  }
  return { score: g.winner === 0 ? 0.5 : (g.winner === 1 ? blackIs : 1 - blackIs) === 0 ? 1 : 0, winner: g.winner, end: g.end, plies: g.moves.length };
}
function runWorker() {
  const engines = workerData.src.map(loadEngine);
  parentPort.on("message", (opening) => {
    const use = [0, 1].map(() => ({ moves: 0, depth: 0, nodes: 0, ms: 0 }));
    // the same opening twice with colours swapped; score is A's
    const games = [0, 1].map((blackIs) => playGame(engines, blackIs, opening, workerData.limit, use));
    parentPort.postMessage({ games, use });
  });
}

/* ---------------- statistics ----------------
   The two games of a pair share an opening, so they are not independent. The error comes from the spread of pair
   scores, not of single games. */
const elo = (s) => (s <= 0 ? -Infinity : s >= 1 ? Infinity : -400 * Math.log10(1 / s - 1));
function stats(pairs) { // pairs: A's score in each pair, 0..1
  const n = pairs.length, mean = pairs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(pairs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const half = 1.96 * sd / Math.sqrt(n);
  return { mean, sd, elo: elo(mean), lo: elo(mean - half), hi: elo(mean + half) };
}
const fmt = (x) => (x === Infinity ? "+∞" : x === -Infinity ? "-∞" : (x > 0 ? "+" : "") + (Math.round(x) || 0));

/* ---------------- command line ---------------- */
const HELP = `두 버전의 engine.js를 서로 붙여 승무패와 Elo 차이를 낸다.

  node tools/match.js [A] [B] [옵션]

A, B   브랜치, 태그, 커밋, 또는 engine.js 파일 경로. 기본은 A = 지금 작업 중인 engine.js, B = main

  --games N    판 수 (기본 200, 짝수로 올림)
  --time MS    한 수 제한 시간, 밀리초 (기본 100)
  --depth N    시간 대신 고정 깊이
  --nodes N    시간 대신 고정 노드 수
  --plies N    시작 국면을 만들 때 두는 무작위 수 (기본 6)
  --seed N     시작 국면 난수 씨앗 (기본 1). 같은 씨앗이면 같은 국면들
  --threads N  동시에 두는 판 수 (기본 코어 수 - 1)`;

function parseArgs(argv) {
  const opt = { games: 200, plies: 6, seed: 1, threads: Math.max(1, os.cpus().length - 1) }, names = [], known = ["games", "time", "depth", "nodes", "plies", "seed", "threads"];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { console.log(HELP); process.exit(0); }
    if (!a.startsWith("-")) { names.push(a); continue; }
    const k = a.slice(2), v = Number(argv[i + 1]);
    if (!known.includes(k)) throw new Error(`모르는 옵션: ${a}`);
    if (argv[i + 1] === undefined || !Number.isInteger(v) || v < (k === "plies" || k === "seed" ? 0 : 1)) throw new Error(`${a} 값이 이상하다: ${argv[i + 1]}`);
    opt[k] = v; i++;
  }
  if (names.length > 2) throw new Error("버전은 두 개까지만 받는다.");
  const limits = ["time", "depth", "nodes"].filter((k) => opt[k]);
  if (limits.length > 1) throw new Error("--time, --depth, --nodes는 하나만 쓴다.");
  const kind = limits[0] || "time";
  opt.limit = { [kind]: opt[kind] || 100 };
  opt.pairs = Math.ceil(opt.games / 2);
  opt.names = names;
  return opt;
}
const ROOT = path.join(__dirname, "..");
const git = (...a) => execFileSync("git", ["-C", ROOT, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
function readVersion(name) {
  if (name === undefined) return { label: "engine.js (작업 중)", src: fs.readFileSync(path.join(ROOT, "engine.js"), "utf8") };
  if (fs.existsSync(name) && fs.statSync(name).isFile()) return { label: name, src: fs.readFileSync(name, "utf8") };
  for (const ref of [name, "origin/" + name]) {
    try {
      const sha = git("rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}").trim();
      return { label: `${ref} (${sha.slice(0, 7)})`, src: git("show", sha + ":engine.js") };
    } catch (e) { /* try the next name */ }
  }
  throw new Error(`"${name}"라는 파일도 커밋도 없거나, 그 커밋에 engine.js가 없다. 원격 브랜치면 git fetch origin부터 해라.`);
}

function main() {
  const opt = parseArgs(process.argv.slice(2));
  const A = readVersion(opt.names[0]), B = readVersion(opt.names[1] === undefined ? "main" : opt.names[1]);
  const openings = makeOpenings(opt.pairs, opt.plies, opt.seed);
  const [kind, val] = Object.entries(opt.limit)[0];
  console.log(`A: ${A.label}\nB: ${B.label}${A.src === B.src ? "\n두 버전의 engine.js가 같다." : ""}`);
  console.log(`${opt.pairs * 2}판, 한 수 ${kind === "time" ? val + "ms" : kind === "depth" ? "깊이 " + val : val + "노드"}, 무작위 ${opt.plies}수 뒤 시작, 씨앗 ${opt.seed}, 동시에 ${opt.threads}판`);

  const pairs = [], games = [], use = [0, 1].map(() => ({ moves: 0, depth: 0, nodes: 0, ms: 0 }));
  const wdl = () => [1, 0.5, 0].map((s) => games.filter((g) => g.score === s).length);
  const line = () => { const s = stats(pairs), [w, d, l] = wdl(); return `${games.length}판  A ${w}승 ${d}무 ${l}패  Elo ${fmt(s.elo)} (${fmt(s.lo)} ~ ${fmt(s.hi)})`; };
  const report = () => {
    if (!pairs.length) return console.log("끝난 짝이 없다.");
    const s = stats(pairs), [w, d, l] = wdl(), n = games.length;
    console.log(`\nA 기준 ${w}승 ${d}무 ${l}패 (${n}판, 득점률 ${(s.mean * 100).toFixed(1)}%)`);
    if (s.sd === 0) console.log(`Elo 차이 ${fmt(s.elo)}. 모든 짝의 점수가 같아서 오차는 못 낸다.`);
    else {
      console.log(`Elo 차이 ${fmt(s.elo)}, 95% 구간 ${fmt(s.lo)} ~ ${fmt(s.hi)}`);
      console.log(s.lo > 0 ? "A가 세다." : s.hi < 0 ? "B가 세다." : "차이가 오차 범위 안이다. 어느 쪽이 센지 모른다.");
    }
    if (pairs.length < 30) console.log("짝이 30개도 안 돼서 구간을 믿기 어렵다.");
    const black = games.filter((g) => g.winner === 1).length, white = games.filter((g) => g.winner === 2).length, long = games.filter((g) => g.end === "length").length;
    console.log(`흑 ${black}승, 백 ${white}승, 평균 ${Math.round(games.reduce((a, g) => a + g.plies, 0) / n)}수${long ? `, ${MAX_PLIES}수를 넘겨 무승부 ${long}판` : ""}`);
    use.forEach((u, i) => console.log(`${"AB"[i]}: 평균 깊이 ${(u.depth / u.moves).toFixed(1)}, 한 수 ${Math.round(u.ms / u.moves)}ms, 초당 ${Math.round(u.nodes / Math.max(1, u.ms))}천 노드`));
  };
  process.on("SIGINT", () => { report(); process.exit(130); });

  let next = 0, shown = Date.now();
  for (let i = 0; i < Math.min(opt.threads, opt.pairs); i++) {
    const w = new Worker(__filename, { workerData: { src: [A.src, B.src], limit: opt.limit } });
    const feed = () => { if (next < openings.length) w.postMessage(openings[next++]); else w.terminate(); };
    w.on("error", (e) => { console.error(e); process.exit(1); });
    w.on("message", (r) => {
      games.push(...r.games); pairs.push((r.games[0].score + r.games[1].score) / 2);
      r.use.forEach((u, j) => { for (const k in u) use[j][k] += u[k]; });
      if (pairs.length === opt.pairs) report();
      else if (Date.now() - shown > 10000) { shown = Date.now(); console.log(line()); }
      feed();
    });
    feed();
  }
}

if (!isMainThread) runWorker();
else if (require.main === module) { try { main(); } catch (e) { console.error(e.message); process.exit(1); } }
else module.exports = { Game, PASS, makeOpenings, stats };
