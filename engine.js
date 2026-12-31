// LOA engine, from loa-turk/index.html (LoaEngine + self-play tuned weights), since made faster and given a small neural net.
// Loaded as a plain script; the page builds its Web Worker from LoaEngine.toString().
/* =====================================================================
   LOA (Lines of Action) engine
   Rules (MSO / Computer Olympiad set, as on Winands' rules page):
     - 8x8, black on top+bottom rows, white on left+right columns, black moves first
     - move along a line exactly as many squares as there are pieces on that line
     - may jump own pieces, may not jump enemy pieces, capture by landing
     - connect all own pieces (8-neighbourhood) to win; single piece = connected
     - a move that connects both sides at once = draw
     - no legal move = pass
     - same position with same side to move a 3rd time = draw
   ===================================================================== */
function LoaEngine(opts) {
  "use strict";
  opts = opts || {};
  const WIN = 30000, MATE_BOUND = 29000, INF = 32000, MAXPLY = 128;
  const NF = 24; // features per side

  /* ---------------- geometry ---------------- */
  const DR = [0, 0, 1, -1, 1, -1, 1, -1], DC = [1, -1, 0, 0, 1, -1, -1, 1];
  const LINES = new Int8Array(256);
  for (let s = 0; s < 64; s++) {
    const r = s >> 3, c = s & 7;
    LINES[s * 4] = r; LINES[s * 4 + 1] = 8 + c;
    LINES[s * 4 + 2] = 16 + (r - c + 7); LINES[s * 4 + 3] = 31 + (r + c);
  }
  const RAY = new Int8Array(64 * 8 * 8).fill(-1), RLEN = new Int8Array(512);
  for (let s = 0; s < 64; s++) for (let d = 0; d < 8; d++) {
    let r = s >> 3, c = s & 7, k = 0;
    for (;;) {
      r += DR[d]; c += DC[d];
      if (r < 0 || r > 7 || c < 0 || c > 7) break;
      RAY[(s * 8 + d) * 8 + k] = r * 8 + c; k++;
    }
    RLEN[s * 8 + d] = k;
  }
  const NBS = new Int16Array(65), NB = new Int8Array(64 * 8);
  { let k = 0;
    for (let s = 0; s < 64; s++) {
      NBS[s] = k;
      const r = s >> 3, c = s & 7;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr, cc = c + dc;
        if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) NB[k++] = rr * 8 + cc;
      }
    }
    NBS[64] = k; }
  // square classes (8-fold symmetry) for the piece-square table
  const CLS = new Int8Array(64), RING = new Int8Array(64);
  { const map = {};
    const order = ["0,0", "0,1", "0,2", "0,3", "1,1", "1,2", "1,3", "2,2", "2,3", "3,3"];
    order.forEach((k, i) => (map[k] = i));
    for (let s = 0; s < 64; s++) {
      const r = s >> 3, c = s & 7;
      let a = Math.min(r, 7 - r), b = Math.min(c, 7 - c);
      if (a > b) { const t = a; a = b; b = t; }
      CLS[s] = map[a + "," + b]; RING[s] = a;
    } }
  const MINSUM = new Int16Array(16);
  for (let n = 0; n < 16; n++) MINSUM[n] = n <= 1 ? 0 : n <= 9 ? n - 1 : 8 + 2 * (n - 9);
  const CHEB = new Int8Array(64 * 64);
  for (let a = 0; a < 64; a++) for (let b = 0; b < 64; b++)
    CHEB[a * 64 + b] = Math.max(Math.abs((a >> 3) - (b >> 3)), Math.abs((a & 7) - (b & 7)));

  /* ---------------- zobrist ---------------- */
  let seed = 0x9e3779b9 | 0;
  const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed | 0; };
  const Z1 = new Int32Array(192), Z2 = new Int32Array(192);
  for (let i = 0; i < 192; i++) { Z1[i] = rnd(); Z2[i] = rnd(); }
  const ZS1 = rnd(), ZS2 = rnd();

  /* ---------------- state ---------------- */
  const board = new Int8Array(64);
  const plist = [null, new Int8Array(16), new Int8Array(16)];
  const pcount = new Int8Array(3);
  const pidx = new Int8Array(64);
  const lineCnt = new Int8Array(46);
  let stm = 1, h1 = 0, h2 = 0, posId = 1;
  const HMAX = 4096;
  const HIST1 = new Int32Array(HMAX), HIST2 = new Int32Array(HMAX), HREV = new Int16Array(HMAX);
  let hp = 0;

  function clearBoard() {
    board.fill(0); pcount.fill(0); lineCnt.fill(0); h1 = 0; h2 = 0;
  }
  function addPiece(s, p) {
    board[s] = p; pidx[s] = pcount[p]; plist[p][pcount[p]++] = s;
    for (let a = 0; a < 4; a++) lineCnt[LINES[s * 4 + a]]++;
    h1 ^= Z1[p * 64 + s]; h2 ^= Z2[p * 64 + s];
  }
  function setPosition(arr, side) {
    clearBoard(); posId++;
    for (let s = 0; s < 64; s++) if (arr[s]) addPiece(s, arr[s]);
    stm = side;
    if (side === 2) { h1 ^= ZS1; h2 ^= ZS2; }
    hp = 0; HIST1[0] = h1; HIST2[0] = h2; HREV[0] = 0;
  }
  function startArray() {
    const b = new Int8Array(64);
    for (let c = 1; c <= 6; c++) { b[c] = 1; b[56 + c] = 1; }
    for (let r = 1; r <= 6; r++) { b[r * 8] = 2; b[r * 8 + 7] = 2; }
    return b;
  }

  // move encoding: from | to<<6 | capture<<12 ; PASS = 8191 is not used as a board move
  const PASS = 8191;
  function make(m) {
    const f = m & 63, t = (m >> 6) & 63, p = board[f], o = 3 - p;
    if (m & 4096) {
      const i = pidx[t], last = plist[o][--pcount[o]];
      plist[o][i] = last; pidx[last] = i;
      h1 ^= Z1[o * 64 + t]; h2 ^= Z2[o * 64 + t];
    } else {
      lineCnt[LINES[t * 4]]++; lineCnt[LINES[t * 4 + 1]]++; lineCnt[LINES[t * 4 + 2]]++; lineCnt[LINES[t * 4 + 3]]++;
    }
    lineCnt[LINES[f * 4]]--; lineCnt[LINES[f * 4 + 1]]--; lineCnt[LINES[f * 4 + 2]]--; lineCnt[LINES[f * 4 + 3]]--;
    board[f] = 0; board[t] = p;
    const i = pidx[f]; plist[p][i] = t; pidx[t] = i;
    h1 ^= Z1[p * 64 + f] ^ Z1[p * 64 + t] ^ ZS1;
    h2 ^= Z2[p * 64 + f] ^ Z2[p * 64 + t] ^ ZS2;
    stm = o; posId++;
    hp++; HIST1[hp] = h1; HIST2[hp] = h2; HREV[hp] = (m & 4096) ? hp : HREV[hp - 1];
  }
  function unmake(m) {
    hp--;
    const f = m & 63, t = (m >> 6) & 63, p = board[t], o = 3 - p;
    board[f] = p;
    const i = pidx[t]; plist[p][i] = f; pidx[f] = i;
    lineCnt[LINES[f * 4]]++; lineCnt[LINES[f * 4 + 1]]++; lineCnt[LINES[f * 4 + 2]]++; lineCnt[LINES[f * 4 + 3]]++;
    if (m & 4096) {
      board[t] = o; pidx[t] = pcount[o]; plist[o][pcount[o]++] = t;
      h1 ^= Z1[o * 64 + t]; h2 ^= Z2[o * 64 + t];
    } else {
      board[t] = 0;
      lineCnt[LINES[t * 4]]--; lineCnt[LINES[t * 4 + 1]]--; lineCnt[LINES[t * 4 + 2]]--; lineCnt[LINES[t * 4 + 3]]--;
    }
    h1 ^= Z1[p * 64 + f] ^ Z1[p * 64 + t] ^ ZS1;
    h2 ^= Z2[p * 64 + f] ^ Z2[p * 64 + t] ^ ZS2;
    stm = p; posId++;
  }
  function makePass() {
    h1 ^= ZS1; h2 ^= ZS2; stm = 3 - stm;
    hp++; HIST1[hp] = h1; HIST2[hp] = h2; HREV[hp] = hp;
  }
  function unmakePass() { hp--; h1 ^= ZS1; h2 ^= ZS2; stm = 3 - stm; }

  function genMoves(side, out, n0) {
    let n = n0;
    const opp = 3 - side, pl = plist[side], cnt = pcount[side];
    for (let i = 0; i < cnt; i++) {
      const s = pl[i], s4 = s * 4, s8 = s * 8;
      for (let a = 0; a < 4; a++) {
        const k = lineCnt[LINES[s4 + a]];
        for (let d = 2 * a; d < 2 * a + 2; d++) {
          if (k > RLEN[s8 + d]) continue;
          const base = (s8 + d) * 8, t = RAY[base + k - 1], bt = board[t];
          if (bt === side) continue;
          let ok = true;
          for (let j = 0; j < k - 1; j++) if (board[RAY[base + j]] === opp) { ok = false; break; }
          if (ok) out[n++] = s | (t << 6) | (bt ? 4096 : 0);
        }
      }
    }
    return n;
  }

  /* ---------------- connectivity ---------------- */
  const STAMP = new Int32Array(64); let stampId = 1;
  const STK = new Int8Array(64);
  const LAB = new Int8Array(64), GSIZE = new Int8Array(48), LABTAG = new Int32Array(3), LABG = new Int8Array(3);
  function bump() { if (++stampId > 2000000000) { STAMP.fill(0); stampId = 1; } return stampId; }
  function connected(side) {
    const n = pcount[side];
    if (n <= 1) return true;
    const st = bump(), pl = plist[side];
    let sp = 0, seen = 1;
    STK[sp++] = pl[0]; STAMP[pl[0]] = st;
    while (sp) {
      const x = STK[--sp];
      for (let j = NBS[x], e = NBS[x + 1]; j < e; j++) {
        const y = NB[j];
        if (board[y] === side && STAMP[y] !== st) {
          STAMP[y] = st; STK[sp++] = y;
          if (++seen === n) return true;
        }
      }
    }
    return false;
  }
  // labels groups of side into LAB / GSIZE, returns group count
  const LCONN = new Int32Array(3), LISO = new Int32Array(3);
  function label(side) {
    if (LABTAG[side] === posId) return LABG[side];
    const n = pcount[side], pl = plist[side], st = bump(), gb = side * 16;
    let g = 0, conn = 0, iso = 0;
    for (let i = 0; i < n; i++) {
      const s0 = pl[i];
      if (STAMP[s0] === st) continue;
      let sp = 0, size = 1;
      STK[sp++] = s0; STAMP[s0] = st; LAB[s0] = g;
      while (sp) {
        const x = STK[--sp];
        for (let j = NBS[x], e = NBS[x + 1]; j < e; j++) {
          const y = NB[j];
          if (board[y] === side) {
            conn++;
            if (STAMP[y] !== st) { STAMP[y] = st; LAB[y] = g; STK[sp++] = y; size++; }
          }
        }
      }
      if (size === 1) iso++;
      GSIZE[gb + g++] = size;
    }
    LABTAG[side] = posId; LABG[side] = g; LCONN[side] = conn; LISO[side] = iso;
    return g;
  }
  // result after a move made by `mover`: 1 mover wins, -1 mover loses, 2 draw, 0 nothing
  function resultAfter(mover, wasCapture) {
    const me = connected(mover);
    const op = wasCapture ? connected(3 - mover) : false;
    if (me && op) return 2;
    if (me) return 1;
    if (op) return -1;
    return 0;
  }
  // can `side` win with one move right now (as if it were side's turn)?
  // Filter: the landing square must touch every group except (possibly) the mover's own singleton group.
  const CAND = new Int8Array(64), ADJ = new Int32Array(64), ADJS = new Int32Array(64), GOOD = new Int32Array(64);
  let adjStamp = 0;
  function canWinNow(side) {
    const n = pcount[side];
    if (n <= 1) return true;
    const g = label(side);
    if (g === 1) return true;
    if (g > 5) return false;
    const full = (1 << g) - 1, gb = side * 16, pl = plist[side];
    const st = ++adjStamp;
    // OR of neighbouring group bits for every square
    let nc = 0;
    for (let i = 0; i < n; i++) {
      const s = pl[i], bit = 1 << LAB[s];
      for (let j = NBS[s], e = NBS[s + 1]; j < e; j++) {
        const t = NB[j];
        if (ADJS[t] !== st) { ADJS[t] = st; ADJ[t] = bit; CAND[nc++] = t; } else ADJ[t] |= bit;
      }
    }
    // singleton groups mask
    let single = 0;
    for (let k = 0; k < g; k++) if (GSIZE[gb + k] === 1) single |= 1 << k;
    // landing squares that could work for some mover
    let any = false;
    for (let c = 0; c < nc; c++) {
      const t = CAND[c];
      if (board[t] === side) continue;
      const miss = full & ~ADJ[t];
      if (miss === 0 || ((miss & (miss - 1)) === 0 && (miss & single))) { GOOD[t] = st; any = true; }
    }
    if (!any) return false;
    const opp = 3 - side;
    for (let i = 0; i < n; i++) {
      const f = pl[i], f4 = f * 4, f8 = f * 8;
      for (let a = 0; a < 4; a++) {
        const k = lineCnt[LINES[f4 + a]];
        for (let d = 2 * a; d < 2 * a + 2; d++) {
          if (k > RLEN[f8 + d]) continue;
          const base = (f8 + d) * 8, t = RAY[base + k - 1];
          if (GOOD[t] !== st) continue;
          const bt = board[t];
          if (bt === side) continue;
          // exact neighbour test without the mover
          const need = GSIZE[gb + LAB[f]] === 1 ? full & ~(1 << LAB[f]) : full;
          let mask = 0;
          for (let j = NBS[t], e = NBS[t + 1]; j < e; j++) {
            const y = NB[j];
            if (y !== f && board[y] === side) mask |= 1 << LAB[y];
          }
          if ((mask & need) !== need) continue;
          let ok = true;
          for (let j = 0; j < k - 1; j++) if (board[RAY[base + j]] === opp) { ok = false; break; }
          if (!ok) continue;
          const m = f | (t << 6) | (bt ? 4096 : 0);
          const saveStm = stm, savePos = posId;
          make(m);
          const r = resultAfter(side, bt !== 0);
          unmake(m);
          stm = saveStm;
          // same position again: keep the cached labels valid
          if (LABTAG[1] === savePos) LABTAG[1] = posId;
          if (LABTAG[2] === savePos) LABTAG[2] = posId;
          if (r === 1) return true;
        }
      }
    }
    return false;
  }

  /* ---------------- evaluation ---------------- */
  const RM = new Int32Array(8), POP7 = new Int8Array(128);
  for (let i = 1; i < 128; i++) POP7[i] = POP7[i >> 1] + (i & 1);
  const MBUF = new Int32Array(256);
  let useMobility = true;
  // writes NF raw features for `side` into F at offset off
  function features(side, F, off) {
    for (let i = 0; i < NF; i++) F[off + i] = 0;
    const n = pcount[side], pl = plist[side];
    if (n === 0) return;
    let sr = 0, sc = 0, minR = 9, maxR = -1, minC = 9, maxC = -1;
    RM[0] = RM[1] = RM[2] = RM[3] = RM[4] = RM[5] = RM[6] = RM[7] = 0;
    for (let i = 0; i < n; i++) {
      const s = pl[i], r = s >> 3, c = s & 7;
      sr += r; sc += c; RM[r] |= 1 << c;
      if (r < minR) minR = r; if (r > maxR) maxR = r;
      if (c < minC) minC = c; if (c > maxC) maxC = c;
      F[off + CLS[s]] += 1;
    }
    const comR = Math.round(sr / n), comC = Math.round(sc / n), com = comR * 8 + comC;
    let sum = 0, mx = 0, far = 0;
    for (let i = 0; i < n; i++) {
      const dd = CHEB[pl[i] * 64 + com];
      sum += dd; if (dd > mx) mx = dd; if (dd >= 3) far++;
    }
    const conc = sum - MINSUM[n];
    F[off + 22] = mx; F[off + 23] = far;
    F[off + 10] = conc;
    F[off + 11] = conc / n;
    const g = label(side);
    F[off + 12] = g - 1;
    F[off + 21] = (g - 1) * (g - 1);
    // isolated / neighbour pairs come from label(); quads from row bitmasks
    let quads = 0;
    for (let r = 0; r < 7; r++) {
      const a = RM[r], b = RM[r + 1];
      if (!a || !b) continue;
      const p1 = a >> 1, p3 = b >> 1;
      quads += POP7[((a & p1 & b) | (a & p1 & p3) | (a & b & p3) | (p1 & b & p3)) & 127];
    }
    F[off + 13] = LISO[side];
    F[off + 14] = LCONN[side] / 2;
    F[off + 15] = quads;
    F[off + 16] = (maxR - minR + 1) * (maxC - minC + 1) - n;
    F[off + 17] = Math.max(Math.abs(sr / n - 3.5), Math.abs(sc / n - 3.5));
    if (useMobility) {
      const m = genMoves(side, MBUF, 0);
      let caps = 0, edge = 0;
      for (let i = 0; i < m; i++) {
        const mv = MBUF[i];
        if (mv & 4096) caps++;
        else if (RING[(mv >> 6) & 63] === 0) edge++;
      }
      F[off + 18] = m; F[off + 19] = caps; F[off + 20] = edge;
    }
  }
  const FEAT_NAMES = ["pst_corner", "pst_0_1", "pst_0_2", "pst_0_3", "pst_1_1", "pst_1_2", "pst_1_3", "pst_2_2",
    "pst_2_3", "pst_center", "conc", "conc_per", "groups", "isolated", "conn_pairs", "quads", "box_holes",
    "com_offcenter", "mobility", "cap_moves", "edge_moves", "groups_sq", "max_dist", "far_pieces"];

  // weights: WO = opening (24 pieces), WE = ending; tempo
  let WO = new Float64Array(NF), WE = new Float64Array(NF), TEMPO_O = 0, TEMPO_E = 0;
  let evalMode = "full";
  // optional small neural correction on top of the linear eval (antisymmetric by construction)
  let MLP = null;
  const NA = new Float64Array(NF), NBF = new Float64Array(NF);
  function setWeights(w) {
    if (w.net) setNet(w.net); else if (w.WO) setNet(null);
    if (w.mlp) {
      const m = w.mlp, H = m.H;
      MLP = { H, mu: Float64Array.from(m.mu), isd: Float64Array.from(m.sd.map((x) => 1 / x)),
              W1: Float64Array.from(m.W1), b1: Float64Array.from(m.b1), w2: Float64Array.from(m.w2),
              ha: new Float64Array(H), hb: new Float64Array(H) };
    } else if (w.WO) MLP = null;
    const pad = (a) => { const o = new Float64Array(NF); for (let i = 0; i < Math.min(NF, a.length); i++) o[i] = a[i]; return o; };
    if (w.WO) WO = pad(w.WO);
    if (w.WE) WE = pad(w.WE);
    if (w.TEMPO_O !== undefined) TEMPO_O = w.TEMPO_O;
    if (w.TEMPO_E !== undefined) TEMPO_E = w.TEMPO_E;
  }
  // hand-made starting weights (before tuning)
  (function initWeights() {
    const w = new Float64Array(NF);
    for (let s = 0; s < 10; s++) w[s] = 0;
    w[1] = 4; w[2] = 8; w[3] = 8; w[4] = 10; w[5] = 14; w[6] = 16; w[7] = 20; w[8] = 22; w[9] = 24;
    w[10] = -14; w[11] = -40; w[12] = -40; w[13] = -25; w[14] = 4; w[15] = 12; w[16] = -2; w[17] = -10;
    w[18] = 2; w[19] = 1; w[20] = -1; w[21] = -4;
    WO = Float64Array.from(w); WE = Float64Array.from(w); TEMPO_O = 10; TEMPO_E = 20;
  })();

  const FS = new Float64Array(NF * 2);
  function evaluate() {
    const p = stm, o = 3 - p;
    if (evalMode === "old") {
      // the previous engine's style: concentration, groups, centre
      return oldSide(p) - oldSide(o);
    }
    features(p, FS, 0); features(o, FS, NF);
    const tot = pcount[1] + pcount[2], ph = tot >= 24 ? 1 : tot <= 10 ? 0 : (tot - 10) / 14;
    let v = TEMPO_E + (TEMPO_O - TEMPO_E) * ph;
    for (let i = 0; i < NF; i++) v += (FS[i] - FS[NF + i]) * (WE[i] + (WO[i] - WE[i]) * ph);
    if (MLP && P.useMlp !== false) v += mlpEval(ph);
    if (NET !== null) v += netEval();
    v = Math.round(v);
    return v > 20000 ? 20000 : v < -20000 ? -20000 : v;
  }
  // h(x) for x = [a, b, ph] with W1 stored row-major (2NF+1) x H ; returns 300 * (w2.relu(h(a,b)) - w2.relu(h(b,a)))
  function mlpEval(ph) {
    const M = MLP, H = M.H, W1 = M.W1, mu = M.mu, isd = M.isd, ha = M.ha, hb = M.hb;
    for (let i = 0; i < NF; i++) { NA[i] = (FS[i] - mu[i]) * isd[i]; NBF[i] = (FS[NF + i] - mu[i]) * isd[i]; }
    const pr = 2 * NF * H;
    for (let j = 0; j < H; j++) { const c = M.b1[j] + W1[pr + j] * ph; ha[j] = c; hb[j] = c; }
    for (let i = 0; i < NF; i++) {
      const a = NA[i], b = NBF[i], ra = i * H, rb = (NF + i) * H;
      if (a === 0 && b === 0) continue;
      for (let j = 0; j < H; j++) {
        const wa = W1[ra + j], wb = W1[rb + j];
        ha[j] += a * wa + b * wb;
        hb[j] += b * wa + a * wb;
      }
    }
    let out = 0;
    for (let j = 0; j < H; j++) {
      const x = ha[j] > 0 ? ha[j] : 0, y = hb[j] > 0 ? hb[j] : 0;
      out += (x - y) * M.w2[j];
    }
    return 300 * out;
  }
  // Piece-square net: a correction learned from self-play, added to the linear eval. Its input is only which square
  // holds whose piece. Two hidden vectors (A1 black's view, A2 white's) are kept for the board in NBD, and only the
  // squares that changed since the last evaluation are added or removed. They are integers, so nothing drifts.
  // Score = scale * out.(relu(mover's view) - relu(other view)).
  let NET = null;
  const NBD = new Int8Array(64);
  // n.w: base64 of little-endian int16, 128 rows of H (64 squares for the view's own pieces, then 64 for the enemy's)
  function setNet(n) {
    if (!n) { NET = null; return; }
    const H = n.H, raw = atob(n.w), T = new Int16Array(128 * H);
    for (let i = 0; i < T.length; i++) T[i] = raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8);
    const pb = new Int32Array(H * 25); // bias for each total piece count
    for (let t = 0; t <= 24; t++) {
      const ph = t <= 10 ? 0 : (t - 10) / 14;
      for (let j = 0; j < H; j++) pb[t * H + j] = Math.round(n.b[j] + n.p[j] * ph);
    }
    NET = { H, T, pb, out: Float64Array.from(n.out), scale: n.scale, A1: new Int32Array(H), A2: new Int32Array(H) };
    NBD.fill(0);
  }
  const ADDS = new Int32Array(64), SUBS = new Int32Array(64);
  function netRow4(A, T, H, a, b, c, d) { for (let j = 0; j < H; j++) A[j] += T[a + j] + T[b + j] - T[c + j] - T[d + j]; }
  function netRow2(A, T, H, a, c) { for (let j = 0; j < H; j++) A[j] += T[a + j] - T[c + j]; }
  function netRow1(A, T, H, a, k) { for (let j = 0; j < H; j++) A[j] += k * T[a + j]; }
  function netEval() {
    const M = NET, H = M.H, A1 = M.A1, A2 = M.A2, T = M.T;
    // rows to add (ADDS) and to take away (SUBS); row = (piece - 1) * 64 + square, the other view flips the piece
    let na = 0, ns = 0;
    for (let s = 0; s < 64; s++) {
      const was = NBD[s], now = board[s];
      if (was === now) continue;
      if (was !== 0) SUBS[ns++] = ((was - 1) << 6) + s;
      if (now !== 0) ADDS[na++] = ((now - 1) << 6) + s;
      NBD[s] = now;
    }
    while (na > 1 && ns > 1) {
      const a = ADDS[--na], b = ADDS[--na], c = SUBS[--ns], d = SUBS[--ns];
      netRow4(A1, T, H, a * H, b * H, c * H, d * H);
      netRow4(A2, T, H, (a ^ 64) * H, (b ^ 64) * H, (c ^ 64) * H, (d ^ 64) * H);
    }
    while (na > 0 && ns > 0) {
      const a = ADDS[--na], c = SUBS[--ns];
      netRow2(A1, T, H, a * H, c * H); netRow2(A2, T, H, (a ^ 64) * H, (c ^ 64) * H);
    }
    while (na > 0) { const a = ADDS[--na]; netRow1(A1, T, H, a * H, 1); netRow1(A2, T, H, (a ^ 64) * H, 1); }
    while (ns > 0) { const c = SUBS[--ns]; netRow1(A1, T, H, c * H, -1); netRow1(A2, T, H, (c ^ 64) * H, -1); }
    const X = stm === 1 ? A1 : A2, Y = stm === 1 ? A2 : A1, pb = M.pb, q = (pcount[1] + pcount[2]) * H, w = M.out;
    let v = 0;
    for (let j = 0; j < H; j++) {
      const c = pb[q + j], x = X[j] + c, y = Y[j] + c;
      if (x > 0) v += x * w[j];
      if (y > 0) v -= y * w[j];
    }
    return v * M.scale;
  }
  function oldSide(p) {
    const n = pcount[p], pl = plist[p];
    if (!n) return 0;
    let sr = 0, sc = 0, cen = 0;
    for (let i = 0; i < n; i++) { sr += pl[i] >> 3; sc += pl[i] & 7; cen += RING[pl[i]] * 2; }
    const com = Math.round(sr / n) * 8 + Math.round(sc / n);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += CHEB[pl[i] * 64 + com];
    return -32 * (sum - MINSUM[n]) - 110 * (label(p) - 1) + 3 * cen;
  }
  // both sides' raw features (for training other model shapes)
  function sideFeatures() {
    features(stm, FS, 0); features(3 - stm, FS, NF);
    return { me: Array.from(FS.subarray(0, NF)), op: Array.from(FS.subarray(NF, 2 * NF)), tot: pcount[1] + pcount[2] };
  }
  // feature vector for tuning: [diff features..., phase] from side-to-move view
  function featureVector() {
    features(stm, FS, 0); features(3 - stm, FS, NF);
    const out = new Float64Array(NF + 1);
    for (let i = 0; i < NF; i++) out[i] = FS[i] - FS[NF + i];
    out[NF] = (pcount[1] + pcount[2]) / 24;
    return out;
  }

  /* ---------------- transposition table ---------------- */
  const TT_BITS = opts.ttBits || 20, TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
  // Entries are 4 Int32: [h1^d1, h2^d2, d1, d2]. A torn read (another thread wrote half of it) fails the key check,
  // so the table can live in a SharedArrayBuffer shared by several searching workers without locks.
  const TT = opts.ttBuf ? new Int32Array(opts.ttBuf) : new Int32Array(TT_SIZE * 4);
  const CTL = opts.ctl || null; // shared Int32Array: CTL[0] is the id of the search helpers should keep running
  let ctlId = 0;
  let gen = 0;
  const EXACT = 1, LOWER = 2, UPPER = 3;
  let ttHitMove = 0, ttHitScore = 0, ttHitDepth = -1, ttHitFlag = 0;
  function ttProbe(ply) {
    const b = (h1 & TT_MASK & ~1) << 2;
    for (let i = b; i < b + 8; i += 4) {
      const d1 = TT[i + 2];
      if ((d1 >> 14 & 3) && (TT[i] ^ d1) === h1) {
        const d2 = TT[i + 3];
        if ((TT[i + 1] ^ d2) !== h2) continue;
        ttHitMove = d1 & 0x3fff; ttHitFlag = d1 >> 14 & 3; ttHitDepth = (d1 >> 16 & 127) - 64;
        let s = d2;
        if (s >= MATE_BOUND) s -= ply; else if (s <= -MATE_BOUND) s += ply;
        ttHitScore = s;
        return true;
      }
    }
    ttHitMove = 0; ttHitDepth = -1; ttHitFlag = 0;
    return false;
  }
  function ttStore(ply, depth, flag, score, move) {
    const b = (h1 & TT_MASK & ~1) << 2;
    let i = -1, odd = b, oddD = 0;
    for (let k = b; k < b + 8; k += 4) {
      const d1 = TT[k + 2];
      if ((d1 >> 14 & 3) && (TT[k] ^ d1) === h1 && (TT[k + 1] ^ TT[k + 3]) === h2) {
        i = k; if (!move) move = d1 & 0x3fff; break;
      }
    }
    if (i < 0) {
      const d1 = TT[b + 2];
      if (!(d1 >> 14 & 3) || (d1 >> 23 & 127) !== gen || (d1 >> 16 & 127) - 64 <= depth) i = b; else i = b + 4;
    }
    if (score >= MATE_BOUND) score += ply; else if (score <= -MATE_BOUND) score -= ply;
    const dd = depth < -64 ? 0 : depth > 63 ? 127 : depth + 64;
    const d1 = (move & 0x3fff) | (flag << 14) | (dd << 16) | (gen << 23), d2 = score;
    TT[i] = h1 ^ d1; TT[i + 1] = h2 ^ d2; TT[i + 2] = d1; TT[i + 3] = d2;
  }
  function ttClear() { TT.fill(0); }

  /* ---------------- search ---------------- */
  const MV = [], SC = [];
  for (let i = 0; i < MAXPLY + 2; i++) { MV.push(new Int32Array(256)); SC.push(new Int32Array(256)); }
  const KIL = new Int32Array((MAXPLY + 2) * 2);
  const HISTO = new Int32Array(3 * 4096);
  const PVT = new Int32Array((MAXPLY + 2) * (MAXPLY + 2)), PVL = new Int32Array(MAXPLY + 2);
  const LMR = [];
  for (let d = 0; d < 64; d++) { LMR.push(new Int8Array(256));
    for (let i = 0; i < 256; i++) LMR[d][i] = d < 2 || i < 2 ? 0 : Math.floor(0.6 + Math.log(d) * Math.log(i) / 2.3); }

  let nodes = 0, stopped = false, deadline = 0, maxNodes = 0, selDepth = 0;
  let P = {}; // search parameters / feature switches
  const DEFAULTS = { nullMove: true, lmr: true, killers: true, qThreat: true, threatExt: true,
                     winCheck: true, mobility: false, evalMode: "full", aspiration: true, qMax: 4 };

  function isRep() {
    for (let j = hp - 2; j >= HREV[hp]; j -= 2) if (HIST1[j] === h1 && HIST2[j] === h2) return true;
    return false;
  }
  function checkStop() {
    if (maxNodes && nodes >= maxNodes) stopped = true;
    else if (deadline && Date.now() >= deadline) stopped = true;
    else if (CTL && Atomics.load(CTL, 0) !== ctlId) stopped = true;
  }

  function orderMoves(n, ply, ttMove) {
    const ms = MV[ply], sc = SC[ply], side = stm, hb = side * 4096;
    // own centre of mass (used for "move towards the group")
    const pl = plist[side], cnt = pcount[side];
    let sr = 0, scc = 0;
    for (let i = 0; i < cnt; i++) { sr += pl[i] >> 3; scc += pl[i] & 7; }
    const com = Math.round(sr / cnt) * 8 + Math.round(scc / cnt);
    const k1 = KIL[ply * 2], k2 = KIL[ply * 2 + 1];
    for (let i = 0; i < n; i++) {
      const m = ms[i];
      if (m === ttMove) { sc[i] = 1 << 30; continue; }
      if (P.killers && (m === k1)) { sc[i] = (1 << 29); continue; }
      if (P.killers && (m === k2)) { sc[i] = (1 << 29) - 1; continue; }
      const f = m & 63, t = (m >> 6) & 63;
      let v = (CHEB[f * 64 + com] - CHEB[t * 64 + com]) * 400 + (RING[t] - RING[f]) * 150;
      if (m & 4096) v += 600;
      sc[i] = v + HISTO[hb + (m & 4095)];
    }
  }
  function pickNext(i, n, ply) {
    const ms = MV[ply], sc = SC[ply];
    let b = i, bv = sc[i];
    for (let j = i + 1; j < n; j++) if (sc[j] > bv) { bv = sc[j]; b = j; }
    if (b !== i) { const t = ms[i]; ms[i] = ms[b]; ms[b] = t; const u = sc[i]; sc[i] = sc[b]; sc[b] = u; }
    return ms[i];
  }
  function histUpdate(side, m, bonus) {
    const i = side * 4096 + (m & 4095);
    HISTO[i] += bonus - Math.trunc(HISTO[i] * Math.abs(bonus) / 16384);
  }

  function qsearch(alpha, beta, ply, qd) {
    nodes++;
    if ((nodes & 1023) === 0) checkStop();
    if (stopped) return 0;
    if (ply > selDepth) selDepth = ply;
    PVL[ply] = 0;
    if (ply >= MAXPLY - 1) return evaluate();
    if (canWinNow(stm)) return WIN - ply - 1;
    const threat = P.qThreat && canWinNow(3 - stm);
    if (!threat) return evaluate();
    if (qd >= P.qMax) return evaluate() - 400; // unresolved threat: assume it costs something
    // opponent threatens to connect: try every move that might stop it
    const ms = MV[ply];
    const n = genMoves(stm, ms, 0);
    if (!n) return -WIN + ply + 2;
    let best = -WIN + ply + 2;
    for (let i = 0; i < n; i++) {
      const m = ms[i], me = stm;
      make(m);
      const r = resultAfter(me, (m & 4096) !== 0);
      let s;
      if (r === 1) s = WIN - ply - 1;
      else if (r === -1) s = -WIN + ply + 1;
      else if (r === 2) s = 0;
      else s = -qsearch(-beta, -alpha, ply + 1, qd + 1);
      unmake(m);
      if (stopped) return 0;
      if (s > best) {
        best = s;
        if (s > alpha) {
          alpha = s;
          PVT[ply * (MAXPLY + 2)] = m;
          const cl = PVL[ply + 1];
          for (let j = 0; j < cl; j++) PVT[ply * (MAXPLY + 2) + 1 + j] = PVT[(ply + 1) * (MAXPLY + 2) + j];
          PVL[ply] = cl + 1;
          if (s >= beta) break;
        }
      }
    }
    return best;
  }

  function search(depth, alpha, beta, ply, isPV, canNull, lastPass) {
    PVL[ply] = 0;
    if (ply > 0) {
      if (isRep()) return 0;
      // mate distance pruning
      const ma = -WIN + ply, mb = WIN - ply - 1;
      if (alpha < ma) alpha = ma;
      if (beta > mb) beta = mb;
      if (alpha >= beta) return alpha;
    }
    if (depth <= 0) return qsearch(alpha, beta, ply, 0);
    nodes++;
    if ((nodes & 1023) === 0) checkStop();
    if (stopped) return 0;
    if (ply > selDepth) selDepth = ply;
    if (ply >= MAXPLY - 1) return evaluate();

    let ttMove = 0;
    if (ttProbe(ply)) {
      ttMove = ttHitMove;
      if (!isPV && ttHitDepth >= depth) {
        const s = ttHitScore;
        if (ttHitFlag === EXACT || (ttHitFlag === LOWER && s >= beta) || (ttHitFlag === UPPER && s <= alpha)) return s;
      }
    }
    if (P.winCheck && canWinNow(stm)) return WIN - ply - 1;

    const inThreat = (P.threatExt || P.nullMove) ? canWinNow(3 - stm) : false;
    if (inThreat && P.threatExt && ply < 2 * rootDepth + 4) depth++;

    // null move
    if (P.nullMove && !isPV && canNull && !inThreat && depth >= 3 && beta < MATE_BOUND && beta > -MATE_BOUND) {
      const ev = evaluate();
      if (ev >= beta) {
        const R = 3 + (depth >> 2);
        makePass();
        const s = -search(depth - 1 - R, -beta, -beta + 1, ply + 1, false, false, false);
        unmakePass();
        if (stopped) return 0;
        if (s >= beta) return s >= MATE_BOUND ? beta : s;
      }
    }

    const ms = MV[ply];
    const n = genMoves(stm, ms, 0);
    if (n === 0) {
      if (lastPass) return 0; // nobody can move
      makePass();
      const s = -search(depth - 1, -beta, -alpha, ply + 1, isPV, false, true);
      unmakePass();
      return s;
    }
    orderMoves(n, ply, ttMove);
    const a0 = alpha, side = stm;
    let best = -INF, bestMove = 0, searched = 0;
    let qn = 0;
    const QB = QBUF[ply];
    for (let i = 0; i < n; i++) {
      const m = pickNext(i, n, ply);
      make(m);
      const r = resultAfter(side, (m & 4096) !== 0);
      let s;
      if (r === 1) s = WIN - ply - 1;
      else if (r === -1) s = -WIN + ply + 1;
      else if (r === 2) s = 0;
      else {
        const quiet = !(m & 4096) && m !== ttMove && SC[ply][i] < (1 << 29) - 1;
        let red = 0;
        if (P.lmr && depth >= 3 && searched >= 3 && quiet && !inThreat) {
          red = LMR[Math.min(depth, 63)][Math.min(i, 255)];
          if (isPV) red = Math.max(0, red - 1);
          if (red > depth - 2) red = depth - 2;
        }
        if (searched === 0) s = -search(depth - 1, -beta, -alpha, ply + 1, isPV, true, false);
        else {
          s = -search(depth - 1 - red, -alpha - 1, -alpha, ply + 1, false, true, false);
          if (s > alpha && red > 0) s = -search(depth - 1, -alpha - 1, -alpha, ply + 1, false, true, false);
          if (s > alpha && s < beta) s = -search(depth - 1, -beta, -alpha, ply + 1, true, true, false);
        }
      }
      unmake(m);
      if (stopped) return 0;
      searched++;
      if (s > best) {
        best = s; bestMove = m;
        if (s > alpha) {
          alpha = s;
          const row = ply * (MAXPLY + 2), nrow = (ply + 1) * (MAXPLY + 2);
          PVT[row] = m;
          const cl = PVL[ply + 1];
          for (let j = 0; j < cl; j++) PVT[row + 1 + j] = PVT[nrow + j];
          PVL[ply] = cl + 1;
          if (s >= beta) {
            if (!(m & 4096)) {
              if (P.killers && KIL[ply * 2] !== m) { KIL[ply * 2 + 1] = KIL[ply * 2]; KIL[ply * 2] = m; }
              histUpdate(side, m, depth * depth);
              for (let j = 0; j < qn; j++) histUpdate(side, QB[j], -depth * depth);
            }
            break;
          }
        }
      }
      if (!(m & 4096) && qn < 255) QB[qn++] = m;
    }
    ttStore(ply, depth, best <= a0 ? UPPER : best >= beta ? LOWER : EXACT, best, bestMove);
    return best;
  }
  const QBUF = [];
  for (let i = 0; i < MAXPLY + 2; i++) QBUF.push(new Int32Array(256));

  let rootDepth = 0;
  // root search with iterative deepening; returns info object
  function think(cfg) {
    cfg = cfg || {};
    P = Object.assign({}, DEFAULTS, cfg.params || {});
    useMobility = P.mobility;
    evalMode = P.evalMode;
    const t0 = Date.now();
    ctlId = cfg.ctlId || 0;
    const timeMs = cfg.time || 0;
    maxNodes = cfg.nodes || 0;
    deadline = timeMs ? t0 + timeMs : 0;
    const softMs = timeMs ? timeMs * (cfg.soft || 0.5) : 0;
    const maxDepth = cfg.depth || 64;
    nodes = 0; stopped = false; selDepth = 0;
    gen = cfg.ctlId ? cfg.ctlId & 127 : (gen + 1) & 127; // helpers and the lead share one id, so their table entries count as the same age
    if (cfg.clearTT) ttClear();
    if (!cfg.keepHistory) { HISTO.fill(0); KIL.fill(0); }
    else for (let i = 0; i < HISTO.length; i++) HISTO[i] >>= 2;

    const root = new Int32Array(256);
    let n = genMoves(stm, root, 0);
    if (cfg.avoid && cfg.avoid.length) { // leave these root moves out (unless nothing else is left)
      let k = 0;
      for (let i = 0; i < n; i++) if (!cfg.avoid.includes(root[i])) root[k++] = root[i];
      if (k) n = k;
    }
    const info = { move: -1, score: 0, depth: 0, pv: [], nodes: 0, ms: 0, sel: 0, side: stm, iters: [] };
    if (n === 0) { info.move = PASS; info.ms = Date.now() - t0; return info; }
    // immediate wins
    const side = stm;
    for (let i = 0; i < n; i++) {
      make(root[i]); const r = resultAfter(side, (root[i] & 4096) !== 0); unmake(root[i]);
      if (r === 1) { info.move = root[i]; info.score = WIN - 1; info.depth = 1; info.pv = [root[i]]; info.lines = [{ move: root[i], score: WIN - 1, pv: [root[i]] }]; info.ms = Date.now() - t0; return info; }
    }
    if (n === 1 && !cfg.analysis && !(cfg.multi > 1)) { info.move = root[0]; info.depth = 0; info.pv = [root[0]]; info.ms = Date.now() - t0; return info; }

    const rs = new Int32Array(n); // ordering scores
    { const ms = MV[0]; for (let i = 0; i < n; i++) ms[i] = root[i];
      orderMoves(n, 0, 0);
      const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => SC[0][b] - SC[0][a]);
      for (let i = 0; i < n; i++) { root[i] = ms[idx[i]]; rs[i] = n - i; } }
    if (cfg.multi > 1) return thinkMulti(cfg, root, n, rs, t0, softMs, maxDepth, info);
    let bestMove = root[0], bestScore = -INF, prevScore = 0, stable = 0, lastPV = [root[0]];
    for (let d = 1; d <= maxDepth; d++) {
      if (cfg.helper && d > 2 && (d + cfg.helper) % 3 === 0) continue;
      rootDepth = d;
      let alpha, beta, delta = 40;
      if (P.aspiration && d >= 4 && Math.abs(prevScore) < MATE_BOUND) { alpha = prevScore - delta; beta = prevScore + delta; }
      else { alpha = -INF; beta = INF; }
      let iterBest = 0, iterScore = -INF, iterPV = null;
      for (;;) {
        // order: previous best first, then by last iteration's node counts
        const r = rootIter(d, alpha, beta, root, n, rs, bestMove);
        if (stopped) {
          // keep partial result if it found a better move than before after searching the first
          if (r.completedFirst && r.move) { iterBest = r.move; iterScore = r.score; iterPV = r.pv; }
          break;
        }
        if (r.score <= alpha) { alpha = Math.max(-INF, alpha - delta); delta *= 2; if (delta > 1000) alpha = -INF; continue; }
        if (r.score >= beta) { beta = Math.min(INF, beta + delta); delta *= 2; if (delta > 1000) beta = INF; continue; }
        iterBest = r.move; iterScore = r.score; iterPV = r.pv;
        break;
      }
      if (iterBest) {
        if (iterBest === bestMove) stable++; else stable = 0;
        bestMove = iterBest; bestScore = iterScore; prevScore = iterScore; lastPV = iterPV;
        if (!stopped) info.depth = d;
      }
      if (stopped) break;
      const el = Date.now() - t0;
      info.iters.push({ d, score: bestScore, ms: el, nodes });
      if (cfg.onInfo) cfg.onInfo({ depth: d, score: bestScore, pv: lastPV.slice(), nodes, ms: el, sel: selDepth });
      if (Math.abs(bestScore) >= MATE_BOUND && d >= 2 && WIN - Math.abs(bestScore) <= d) break;
      if (softMs) {
        let lim = softMs;
        if (stable >= 3) lim *= 0.6;
        if (el >= lim) break;
      }
      if (maxNodes && nodes >= maxNodes * 0.6) break;
    }
    info.move = bestMove; info.score = bestScore === -INF ? 0 : bestScore; info.pv = lastPV;
    info.nodes = nodes; info.ms = Date.now() - t0; info.sel = selDepth;
    return info;
  }

  // ---- analysis: exact scores and lines for the best k root moves ----
  function thinkMulti(cfg, root, n, rs, t0, softMs, maxDepth, info) {
    const k = Math.min(cfg.multi, n);
    let lines = null;
    for (let d = 1; d <= maxDepth; d++) {
      rootDepth = d;
      if (lines) { // previous best lines first, then the rest by effort spent on them
        const top = lines.map((x) => x.move), rest = [];
        for (let i = 0; i < n; i++) if (!top.includes(root[i])) rest.push([root[i], rs[i]]);
        rest.sort((a, b) => b[1] - a[1]);
        let j = 0;
        for (const m of top) { root[j] = m; rs[j] = 2e9; j++; }
        for (const [m, v] of rest) { root[j] = m; rs[j] = v; j++; }
      }
      const res = rootIterMulti(d, root, n, rs, k);
      if (stopped) { if (!lines && res.length) lines = res; break; }
      lines = res; info.depth = d;
      const el = Date.now() - t0;
      if (cfg.onInfo) cfg.onInfo({ depth: d, score: lines[0].score, pv: lines[0].pv.slice(), nodes, ms: el, sel: selDepth,
                                   lines: lines.map((x) => ({ move: x.move, score: x.score, pv: x.pv.slice() })) });
      if (Math.abs(lines[0].score) >= MATE_BOUND && WIN - Math.abs(lines[0].score) <= d) break;
      if (softMs && el >= softMs) break;
      if (maxNodes && nodes >= maxNodes * 0.6) break;
    }
    lines = lines || [];
    info.lines = lines;
    info.move = lines.length ? lines[0].move : root[0];
    info.score = lines.length ? lines[0].score : 0;
    info.pv = lines.length ? lines[0].pv : [info.move];
    info.nodes = nodes; info.ms = Date.now() - t0; info.sel = selDepth;
    return info;
  }
  function rootIterMulti(d, root, n, rs, k) {
    const side = stm, res = [];
    let kth = -INF;
    for (let i = 0; i < n; i++) {
      const m = root[i], n0 = nodes;
      make(m);
      const r = resultAfter(side, (m & 4096) !== 0);
      let s, exact = false, pv = null;
      if (r !== 0) { s = r === 1 ? WIN - 1 : r === -1 ? -WIN + 1 : 0; exact = true; pv = [m]; }
      else {
        if (res.length < k) { s = -search(d - 1, -INF, INF, 1, true, true, false); exact = true; }
        else {
          s = -search(d - 1, -kth - 1, -kth, 1, false, true, false);
          if (s > kth && !stopped) { s = -search(d - 1, -INF, INF, 1, true, true, false); exact = true; }
        }
        if (exact && !stopped) { pv = [m]; for (let j = 0; j < PVL[1]; j++) pv.push(PVT[(MAXPLY + 2) + j]); }
      }
      unmake(m);
      if (stopped) break;
      rs[i] = Math.min(2e9, nodes - n0);
      if (exact) {
        res.push({ move: m, score: s, pv });
        res.sort((a, b) => b.score - a.score);
        if (res.length > k) res.length = k;
        if (res.length >= k) kth = res[k - 1].score;
      }
    }
    return res;
  }

  // ---- human-like play for the weaker levels ----
  // Reads only cfg.depth plies, overlooks some quiet moves, judges with noise, likes captures a little,
  // and on some turns misses its own immediate connection or the opponent's (cfg.missWin / cfg.blind).
  function thinkHuman(cfg) {
    const t0 = Date.now(), side = stm, op = 3 - side, rand = cfg.rand || Math.random;
    P = Object.assign({}, DEFAULTS); useMobility = P.mobility; evalMode = P.evalMode;
    const root = new Int32Array(256), n = genMoves(side, root, 0);
    if (n === 0) return { move: PASS, score: 0, depth: 0, pv: [], nodes: 0, ms: 0, side };
    const wins = [], facts = new Map();
    for (let i = 0; i < n; i++) {
      const m = root[i];
      make(m);
      const r = resultAfter(side, (m & 4096) !== 0);
      if (r === 1) wins.push(m);
      // what the move looks like at a glance: the position right after it, without the opponent's reply
      else facts.set(m, { allowsWin: r === 0 && canWinNow(op), glance: r === 0 ? -evaluate() : r === 2 ? 0 : -WIN + 1 });
      unmake(m);
    }
    if (wins.length && (rand() >= (cfg.missWin || 0) || wins.length === n))
      return { move: wins[0], score: WIN - 1, depth: 1, pv: [wins[0]], nodes: 0, ms: Date.now() - t0, side };
    const blind = rand() < (cfg.blind || 0); // this turn the opponent's next-move connection goes unseen
    const info = think({ depth: cfg.depth || 1, time: cfg.time || 3000, soft: 1, multi: 256, keepHistory: true, avoid: wins });
    const lines = info.lines && info.lines.length ? info.lines : [{ move: info.move, score: info.score, pv: [info.move] }];
    const prob = (s) => (s >= MATE_BOUND ? 1 : s <= -MATE_BOUND ? 0 : 1 / (1 + Math.exp(-s / 300)));
    const gauss = () => { let u = 0; while (!u) u = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()); };
    let pick = null, pickV = -Infinity;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], f = facts.get(l.move);
      // quiet moves sometimes never get looked at; captures always catch the eye
      if (i > 0 && !(l.move & 4096) && rand() < (cfg.overlook || 0)) continue;
      let v = blind && f && f.allowsWin ? prob(f.glance) : prob(l.score);
      if (l.move & 4096) v += cfg.capBias || 0;
      v += gauss() * (cfg.noise || 0);
      if (v > pickV) { pickV = v; pick = l; }
    }
    if (!pick) pick = lines[0];
    return { move: pick.move, score: lines[0].score, depth: info.depth, pv: pick.pv, nodes: info.nodes, ms: Date.now() - t0, side,
             chosen: pick.score, best: lines[0].move };
  }

  // ---- plain-language facts about one move (for explanations) ----
  function concOf(side) {
    const n = pcount[side], pl = plist[side];
    if (n <= 1) return 0;
    let sr = 0, sc = 0;
    for (let i = 0; i < n; i++) { sr += pl[i] >> 3; sc += pl[i] & 7; }
    const com = Math.round(sr / n) * 8 + Math.round(sc / n);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += CHEB[pl[i] * 64 + com];
    return sum - MINSUM[n];
  }
  function describe(m) {
    const me = stm, op = 3 - me;
    const out = { capture: (m & 4096) !== 0, groupsBefore: label(me), concBefore: concOf(me),
                  oppGroupsBefore: label(op), oppThreatBefore: canWinNow(op),
                  ringFrom: RING[m & 63], ringTo: RING[(m >> 6) & 63] };
    make(m);
    out.result = resultAfter(me, out.capture);
    out.groupsAfter = label(me); out.concAfter = concOf(me); out.oppGroupsAfter = label(op);
    out.threat = out.result === 0 ? canWinNow(me) : false;      // I can connect next turn
    out.allowsWin = out.result === 0 ? canWinNow(op) : false;   // opponent can connect right away
    unmake(m);
    out.blocks = out.oppThreatBefore && !out.allowsWin && out.result === 0;
    return out;
  }

  function rootIter(d, alpha, beta, root, n, rs, prevBest) {
    // sort root moves: previous best first, then by rs (descending)
    for (let i = 0; i < n; i++) if (root[i] === prevBest) { const t = root[0]; root[0] = root[i]; root[i] = t; const u = rs[0]; rs[0] = rs[i]; rs[i] = u; break; }
    for (let i = 2; i < n; i++) { const m = root[i], v = rs[i]; let j = i - 1;
      while (j >= 1 && rs[j] < v) { root[j + 1] = root[j]; rs[j + 1] = rs[j]; j--; }
      root[j + 1] = m; rs[j + 1] = v; }
    const side = stm;
    let best = -INF, bestMove = 0, pv = null, raised = false, completedFirst = false;
    const a0 = alpha;
    for (let i = 0; i < n; i++) {
      const m = root[i], n0 = nodes;
      make(m);
      const r = resultAfter(side, (m & 4096) !== 0);
      let s;
      if (r === 1) s = WIN - 1;
      else if (r === -1) s = -WIN + 1;
      else if (r === 2) s = 0;
      else if (i === 0) s = -search(d - 1, -beta, -alpha, 1, true, true, false);
      else {
        s = -search(d - 1, -alpha - 1, -alpha, 1, false, true, false);
        if (s > alpha && s < beta && !stopped) s = -search(d - 1, -beta, -alpha, 1, true, true, false);
      }
      unmake(m);
      if (stopped) break;
      rs[i] = Math.min(2e9, nodes - n0);
      if (i === 0) completedFirst = true;
      if (s > best) {
        best = s; bestMove = m;
        if (s > alpha) {
          alpha = s; if (i > 0) raised = true;
          pv = [m];
          for (let j = 0; j < PVL[1]; j++) pv.push(PVT[(MAXPLY + 2) + j]);
          if (s >= beta) break;
        }
      }
    }
    if (bestMove && !pv) pv = [bestMove];
    return { move: bestMove, score: best, pv, raised: raised || completedFirst, completedFirst };
  }

  /* ---------------- game helpers ---------------- */
  function legalMoves() { const o = new Int32Array(256); const n = genMoves(stm, o, 0); return Array.from(o.subarray(0, n)); }
  function play(m) { if (m === PASS) makePass(); else make(m); }
  function snapshot() { return { board: Array.from(board), stm }; }

  return {
    WIN, MATE_BOUND, PASS, NF, FEAT_NAMES,
    startArray, setPosition,
    setStart() { setPosition(startArray(), 1); },
    play, legalMoves, snapshot, think, thinkHuman, evaluate: () => { P = Object.assign({}, DEFAULTS); return evaluate(); },
    resultAfter, connected, canWinNow, featureVector, sideFeatures, setWeights, describe,
    getWeights: () => ({ WO: Array.from(WO), WE: Array.from(WE), TEMPO_O, TEMPO_E }),
    setParams(p) { P = Object.assign({}, DEFAULTS, p || {}); useMobility = P.mobility; evalMode = P.evalMode; },
    get stm() { return stm; }, get hash() { return [h1, h2]; }, get board() { return board; },
    pieceCount: (p) => pcount[p], ttClear,
    // internals for testing
    _genMoves: genMoves, _make: make, _unmake: unmake, _label: label, _lineCnt: lineCnt,
    moveStr(m) {
      if (m === PASS) return "pass";
      const sq = (s) => "abcdefgh"[s & 7] + (8 - (s >> 3));
      return sq(m & 63) + (m & 4096 ? "x" : "-") + sq((m >> 6) & 63);
    },
  };
}


const TUNED_WEIGHTS = {"WO": [96.864, 156.962, 209.021, 193.586, 239.497, 280.08, 275.425, 277.555, 308.905, 309.464, -44.467, 688.544, 19.968, 3.601, 7.934, -5.964, -0.098, 68.677, 0.0, 0.0, 0.0, -2.051, 16.209, -3.139], "WE": [-93.793, -27.813, 92.501, 125.82, 127.76, 190.215, 261.451, 315.138, 348.869, 357.837, -93.065, 185.76, -217.487, 37.259, 34.84, -1.293, -3.077, 183.47, 0.0, 0.0, 0.0, 15.844, -21.177, -2.859], "TEMPO_O": 98.462, "TEMPO_E": 155.506, "net": {"H": 128, "scale": 0.41015625, "b": [-210, -331, -154, -72, -69, -255, -121, 114, -191, -195, -117, -159, -38, -225, 82, 2, -459, 14, 3, -144, -529, 96, -84, -401, -95, 2, -321, -225, -341, -248, -435, -257, -383, -214, -17, -555, 5, -378, 30, -432, -105, 111, -202, -200, -215, -60, -300, -349, -223, 45, -324, -298, -53, -290, -37, -33, -144, -335, -120, -21, -297, -121, -172, -97, 59, 58, -4, -186, 40, -63, -72, 89, -165, -264, -157, 90, -80, 54, -418, -53, -448, -2, -105, -19, -373, -127, -159, -290, 12, -465, 183, 46, -381, -44, -265, -66, -299, -336, 6, -313, -478, -281, -447, -259, -222, -610, -251, -217, -233, -103, -119, 168, -280, -103, -184, -95, -160, -241, -111, -209, 14, -208, -306, -31, -309, -483, 38, -249], "p": [-237.3, 171.0, -112.2, -275.2, -242.5, -15.6, -117.2, -401.6, -69.9, -95.2, -4.6, -252.7, -326.1, -155.2, -580.4, -272.3, 257.2, -307.8, -194.8, -10.6, -363.3, -342.9, -168.4, 247.0, -45.4, -194.1, -58.4, -41.1, -27.1, -20.4, 164.7, -21.3, 135.7, 23.4, -119.0, -135.9, -143.7, 158.1, -607.4, -199.7, 37.1, -469.1, 15.3, -29.4, -403.5, -459.4, 64.2, 72.4, -210.0, -338.3, -238.3, -453.6, -420.5, -6.5, -250.7, -177.5, -183.7, -74.8, -203.7, -100.7, 73.9, -371.7, -92.7, 15.6, -250.1, -376.8, -259.8, -4.1, -554.0, -318.5, -92.5, -742.3, -338.5, 69.2, -415.8, -384.4, -220.1, -337.1, 170.4, -310.6, 230.2, -314.3, -77.4, -399.8, 154.6, -208.9, 72.0, -184.8, -409.8, 14.3, -487.2, -326.4, -100.7, -118.1, -63.4, -163.4, -109.7, -178.3, -701.4, -6.9, 187.5, -10.5, -74.4, -155.6, -52.9, 211.8, -100.3, 54.5, 198.0, -261.3, -57.3, -506.6, -42.1, -33.8, -64.2, 57.6, -68.6, -28.0, -111.1, -182.0, -132.9, -110.0, 86.0, -92.0, 78.0, 236.5, -38.6, -105.5], "out": [-0.12028, -0.08208, -0.09318, -0.08962, 0.07066, -0.0798, -0.07727, 0.07486, 0.07779, -0.09651, -0.07548, 0.12664, 0.10905, -0.10969, -0.25599, 0.0667, -0.07841, 0.06736, 0.07454, 0.08555, -0.18625, 0.07041, 0.06847, 0.07141, -0.05894, 0.07077, -0.09949, 0.07404, -0.09253, 0.07055, -0.08673, -0.05089, 0.0924, 0.10607, -0.05951, -0.06771, 0.07736, 0.0648, -0.35595, 0.09516, -0.05646, 0.06358, -0.05232, 0.07418, 0.08354, 0.11296, -0.05173, 0.07614, -0.09356, -0.0999, -0.13849, 0.10685, -0.08215, -0.06505, 0.06322, -0.05093, 0.15266, 0.09405, 0.10311, -0.0631, 0.08111, 0.34516, -0.0739, 0.06484, -0.0599, -0.06933, -0.09858, -0.07341, -0.3572, 0.10415, 0.06761, 0.27401, -0.07398, -0.08621, 0.0675, -0.0641, -0.06845, 0.07315, 0.11125, -0.11328, 0.07874, -0.08715, -0.06793, 0.07388, -0.09034, 0.09688, -0.07231, -0.07385, 0.08566, 0.09401, 0.09078, -0.10598, -0.08416, -0.06075, -0.099, -0.0701, -0.09208, -0.11156, -0.19856, -0.06555, 0.10986, 0.06345, 0.08297, 0.10431, 0.07041, -0.11868, -0.11652, 0.06449, 0.06265, -0.1294, 0.05573, 0.09871, 0.09943, -0.06514, -0.08106, -0.05154, 0.06815, 0.06378, 0.08631, -0.00834, -0.05815, -0.07776, -0.07876, 0.06938, 0.07216, -0.12069, 0.06757, 0.10597], "w": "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"}};
