/* 客語朗讀練習 — 聲音分析核心（瀏覽器與 Node 共用，無外部相依）
 * 特徵：能量、音高（YIN）、MFCC；比對：DTW 對齊後計算相似度、聲調、語速、停頓。
 */
(function (root) {
  'use strict';
  const SR = 16000;          // 分析取樣率
  const HOP = 0.02;          // 每 20ms 一個分析框
  const HOPN = SR * HOP;     // 320
  const NFFT = 512;
  const NMEL = 26, NCEP = 13;

  // ---------- FFT ----------
  function makeFFT(n) {
    const rev = new Uint32Array(n);
    const lg = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < lg; b++) r |= ((i >> b) & 1) << (lg - 1 - b); rev[i] = r; }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n); }
    return function (re, im) {
      for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0, k = 0; j < half; j++, k += step) {
            const a = i + j, b = a + half;
            const tr = re[b] * cos[k] - im[b] * sin[k];
            const ti = re[b] * sin[k] + im[b] * cos[k];
            re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          }
        }
      }
    };
  }
  const fft = makeFFT(NFFT);
  const hamming = new Float64Array(NFFT);
  const WIN = 400; // 25ms
  for (let i = 0; i < WIN; i++) hamming[i] = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (WIN - 1));

  const mel = f => 2595 * Math.log10(1 + f / 700);
  const imel = m => 700 * (Math.pow(10, m / 2595) - 1);
  const melFB = (function () {
    const lo = mel(80), hi = mel(7000), pts = [];
    for (let i = 0; i < NMEL + 2; i++) pts.push(Math.floor((NFFT + 1) * imel(lo + (hi - lo) * i / (NMEL + 1)) / SR));
    const fb = [];
    for (let m = 1; m <= NMEL; m++) {
      const w = new Float64Array(NFFT / 2 + 1);
      for (let k = pts[m - 1]; k < pts[m]; k++) w[k] = (k - pts[m - 1]) / (pts[m] - pts[m - 1]);
      for (let k = pts[m]; k < pts[m + 1]; k++) w[k] = (pts[m + 1] - k) / (pts[m + 1] - pts[m]);
      fb.push(w);
    }
    return fb;
  })();
  const dct = (function () {
    const t = [];
    for (let c = 0; c < NCEP; c++) { const r = new Float64Array(NMEL); for (let m = 0; m < NMEL; m++) r[m] = Math.cos(Math.PI * c * (m + 0.5) / NMEL); t.push(r); }
    return t;
  })();

  // ---------- 特徵 ----------
  /** x: Float32Array 16kHz mono；回傳每 20ms 的 rms(dB)、f0(Hz,0=無聲)、mfcc */
  function features(x) {
    const n = Math.max(1, Math.floor((x.length - WIN) / HOPN) + 1);
    const db = new Float32Array(n), f0 = new Float32Array(n), mf = [];
    const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
    for (let f = 0; f < n; f++) {
      const o = f * HOPN;
      let e = 0;
      re.fill(0); im.fill(0);
      let prev = o > 0 ? x[o - 1] : 0;
      for (let i = 0; i < WIN; i++) {
        const v = x[o + i] || 0; e += v * v;
        re[i] = (v - 0.97 * prev) * hamming[i]; prev = v;
      }
      db[f] = 10 * Math.log10(e / WIN + 1e-10);
      fft(re, im);
      const c = new Float32Array(NCEP);
      const lm = new Float64Array(NMEL);
      for (let m = 0; m < NMEL; m++) {
        const w = melFB[m]; let s = 0;
        for (let k = 0; k <= NFFT / 2; k++) if (w[k]) s += w[k] * (re[k] * re[k] + im[k] * im[k]);
        lm[m] = Math.log(s + 1e-8);
      }
      for (let k = 0; k < NCEP; k++) { let s = 0; const r = dct[k]; for (let m = 0; m < NMEL; m++) s += r[m] * lm[m]; c[k] = s; }
      mf.push(c);
    }
    pitchYin(x, f0, n);
    return { n, db, f0, mf };
  }

  /** YIN 音高偵測（在 8kHz 降頻後計算以節省時間） */
  function pitchYin(x, out, n) {
    const y = new Float32Array(Math.floor(x.length / 2));
    for (let i = 0; i < y.length; i++) y[i] = 0.5 * (x[2 * i] + (x[2 * i + 1] || 0)); // 簡易低通+降頻
    const sr = SR / 2, W = 320, tmin = Math.floor(sr / 450), tmax = Math.ceil(sr / 70);
    const d = new Float64Array(tmax + 1);
    for (let f = 0; f < n; f++) {
      const o = Math.floor(f * HOPN / 2);
      if (o + W + tmax >= y.length) { out[f] = 0; continue; }
      let energy = 0;
      for (let i = 0; i < W; i++) energy += y[o + i] * y[o + i];
      if (energy / W < 1e-6) { out[f] = 0; continue; }
      d[0] = 1; let run = 0, best = -1;
      for (let t = 1; t <= tmax; t++) {
        let s = 0;
        for (let i = 0; i < W; i++) { const v = y[o + i] - y[o + i + t]; s += v * v; }
        run += s; d[t] = run > 0 ? s * t / run : 1;
      }
      for (let t = tmin; t < tmax; t++) {
        if (d[t] < 0.15) { while (t + 1 < tmax && d[t + 1] < d[t]) t++; best = t; break; }
      }
      if (best < 0) { // 取全域最小，但門檻較寬
        let mv = 1e9; for (let t = tmin; t < tmax; t++) if (d[t] < mv) { mv = d[t]; best = t; }
        if (mv > 0.35) { out[f] = 0; continue; }
      }
      const a = d[best - 1], b = d[best], c = d[best + 1] !== undefined ? d[best + 1] : b;
      const den = a - 2 * b + c;
      const tau = best + (den ? 0.5 * (a - c) / den : 0);
      out[f] = sr / tau;
    }
    // 中值濾波去除跳點
    const tmp = Float32Array.from(out);
    for (let f = 2; f < n - 2; f++) {
      const w = [tmp[f - 2], tmp[f - 1], tmp[f], tmp[f + 1], tmp[f + 2]];
      if (tmp[f] > 0) { const v = w.filter(z => z > 0).sort((p, q) => p - q); out[f] = v[v.length >> 1]; }
    }
  }

  // ---------- 語音區段 ----------
  function voiceActivity(F) {
    const sorted = Array.from(F.db).sort((a, b) => a - b);
    const floor = sorted[Math.floor(sorted.length * 0.1)] || -100;
    const peak = sorted[Math.floor(sorted.length * 0.98)] || 0;
    const th = Math.max(floor + 0.35 * (peak - floor), peak - 38);
    const v = new Uint8Array(F.n);
    for (let i = 0; i < F.n; i++) v[i] = F.db[i] > th ? 1 : 0;
    // 補洞（<80ms）
    for (let i = 1, gap = 0; i < F.n; i++) {
      if (!v[i]) gap++; else { if (gap > 0 && gap <= 4) for (let k = i - gap; k < i; k++) v[k] = 1; gap = 0; }
    }
    let s = 0; while (s < F.n && !v[s]) s++;
    let e = F.n - 1; while (e > s && !v[e]) e--;
    return { v, start: Math.max(0, s - 2), end: Math.min(F.n - 1, e + 2), th };
  }

  /** 停頓：靜音 >= minDur 秒（只計算語音中間） */
  function pauses(vad, minDur) {
    const out = []; const m = Math.round(minDur / HOP);
    let i = vad.start;
    while (i <= vad.end) {
      if (!vad.v[i]) { let j = i; while (j <= vad.end && !vad.v[j]) j++; if (j - i >= m && i > vad.start && j <= vad.end) out.push([i, j]); i = j; } else i++;
    }
    return out;
  }

  // ---------- DTW ----------
  function cmvn(mf, s, e) {
    const D = NCEP, n = e - s + 1, mu = new Float64Array(D), sd = new Float64Array(D);
    for (let i = s; i <= e; i++) for (let k = 1; k < D; k++) mu[k] += mf[i][k] / n;
    for (let i = s; i <= e; i++) for (let k = 1; k < D; k++) sd[k] += (mf[i][k] - mu[k]) ** 2 / n;
    const out = [];
    for (let i = s; i <= e; i++) { const r = new Float32Array(D - 1); for (let k = 1; k < D; k++) r[k - 1] = (mf[i][k] - mu[k]) / Math.sqrt(sd[k] + 1e-8); out.push(r); }
    return out;
  }
  function dist(a, b) { let s = 0; for (let k = 0; k < a.length; k++) { const d = a[k] - b[k]; s += d * d; } return Math.sqrt(s); }

  /** 帶狀 DTW；回傳 path [[i,j],...] 與平均距離 */
  function dtw(A, B) {
    const n = A.length, m = B.length;
    const band = Math.max(40, Math.ceil(Math.abs(n - m) + 0.18 * Math.max(n, m)));
    const lo = new Int32Array(n), hi = new Int32Array(n);
    for (let i = 0; i < n; i++) { const c = Math.round(i * (m - 1) / Math.max(1, n - 1)); lo[i] = Math.max(0, c - band); hi[i] = Math.min(m - 1, c + band); }
    const W = 2 * band + 1;
    const cost = new Float32Array(n * W).fill(Infinity);
    const len = new Uint16Array(n * W);
    const dir = new Uint8Array(n * W);
    const at = (i, j) => (j < lo[i] || j > hi[i]) ? -1 : i * W + (j - lo[i]);
    for (let i = 0; i < n; i++) {
      for (let j = lo[i]; j <= hi[i]; j++) {
        const d = dist(A[i], B[j]); const p = at(i, j);
        if (i === 0 && j === 0) { cost[p] = d; len[p] = 1; continue; }
        let best = Infinity, bd = 0, bl = 0, q;
        // 正規化後比較（以路徑長平均），避免偏好短路徑
        if (i > 0 && j > 0 && (q = at(i - 1, j - 1)) >= 0 && cost[q] < Infinity) { const v = cost[q] + d; if (v / (len[q] + 1) < best) { best = v / (len[q] + 1); bd = 0; bl = q; } }
        if (i > 0 && (q = at(i - 1, j)) >= 0 && cost[q] < Infinity) { const v = cost[q] + d * 1.1; if (v / (len[q] + 1) < best) { best = v / (len[q] + 1); bd = 1; bl = q; } }
        if (j > 0 && (q = at(i, j - 1)) >= 0 && cost[q] < Infinity) { const v = cost[q] + d * 1.1; if (v / (len[q] + 1) < best) { best = v / (len[q] + 1); bd = 2; bl = q; } }
        if (best < Infinity) { cost[p] = cost[bl] + d * (bd ? 1.1 : 1); len[p] = Math.min(65535, len[bl] + 1); dir[p] = bd; }
      }
    }
    let i = n - 1, j = m - 1; const path = [];
    if (at(i, j) < 0 || cost[at(i, j)] === Infinity) return null;
    let total = 0;
    while (i > 0 || j > 0) {
      path.push([i, j]); total += dist(A[i], B[j]);
      const dd = dir[at(i, j)];
      if (dd === 0) { i--; j--; } else if (dd === 1) i--; else j--;
      if (i < 0 || j < 0) break;
    }
    path.push([0, 0]); total += dist(A[0], B[0]);
    path.reverse();
    return { path, mean: total / path.length };
  }

  // ---------- 比對 ----------
  const semis = (f, ref) => 12 * Math.log2(f / ref);
  function median(arr) { const v = arr.filter(z => z > 0).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : 0; }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /** 隨機框間平均距離（用來把 DTW 距離正規化成分數） */
  function baseline(A, B) {
    let s = 0, c = 0, seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let k = 0; k < 600; k++) { s += dist(A[Math.floor(rnd() * A.length)], B[Math.floor(rnd() * B.length)]); c++; }
    return s / c;
  }

  /**
   * ref, usr: features()；refMarks: 範本中各句的起點框（相對於 ref 開頭），用來切出逐句結果
   */
  function compare(ref, usr, refMarks) {
    const vr = voiceActivity(ref), vu = voiceActivity(usr);
    const durR = (vr.end - vr.start) * HOP, durU = (vu.end - vu.start) * HOP;
    if (durU < 0.3) return { error: '沒有偵測到聲音，請靠近麥克風再錄一次。' };
    const A = cmvn(ref.mf, vr.start, vr.end), B = cmvn(usr.mf, vu.start, vu.end);
    const r = dtw(A, B);
    if (!r) return { error: '對齊失敗：錄音長度和範本差太多，請確認錄的是勾選的句子。' };
    const base = baseline(A, B);
    const ratio = r.mean / base;                       // 越小越像；同一人約 0.45、不同內容約 0.95
    const sim = clamp(Math.round(100 * (0.98 - ratio) / (0.98 - 0.5)), 0, 100);

    // 聲調：以各自的中位數音高為基準換成半音，沿對齊路徑比較
    const mR = median(Array.from(ref.f0).slice(vr.start, vr.end + 1));
    const mU = median(Array.from(usr.f0).slice(vu.start, vu.end + 1));
    const pr = [], pu = [];
    // 把使用者音高映射到範本時間軸
    const warped = new Float32Array(vr.end - vr.start + 1);
    const cnt = new Float32Array(warped.length);
    for (const [i, j] of r.path) {
      const fr = ref.f0[vr.start + i], fu = usr.f0[vu.start + j];
      if (fu > 0 && mU > 0) { warped[i] += semis(fu, mU); cnt[i]++; }
      if (fr > 0 && fu > 0 && mR > 0 && mU > 0) { pr.push(semis(fr, mR)); pu.push(semis(fu, mU)); }
    }
    for (let i = 0; i < warped.length; i++) warped[i] = cnt[i] ? warped[i] / cnt[i] : NaN;
    let tone = null, toneDiff = null, corr = null;
    if (pr.length > 15) {
      let s = 0; for (let k = 0; k < pr.length; k++) s += Math.abs(pr[k] - pu[k]); toneDiff = s / pr.length;
      const ma = pr.reduce((a, b) => a + b) / pr.length, mb = pu.reduce((a, b) => a + b) / pu.length;
      let sab = 0, saa = 0, sbb = 0;
      for (let k = 0; k < pr.length; k++) { sab += (pr[k] - ma) * (pu[k] - mb); saa += (pr[k] - ma) ** 2; sbb += (pu[k] - mb) ** 2; }
      corr = sab / Math.sqrt(saa * sbb + 1e-9);
      tone = clamp(Math.round(0.5 * clamp(100 - (toneDiff - 1.2) * 22, 0, 100) + 0.5 * clamp(corr, 0, 1) * 100), 0, 100);
    }

    // 語速
    const speed = durU / durR; // >1 表示比範本慢
    const speedScore = clamp(Math.round(100 - Math.max(0, Math.abs(Math.log(speed)) - 0.08) * 220), 0, 100);

    // 停頓：範本中的停頓位置（>=0.25s）對應到使用者是否也有停頓
    const pR = pauses(vr, 0.25), pU = pauses(vu, 0.25);
    const mapRU = new Int32Array(vr.end - vr.start + 1).fill(-1);
    for (const [i, j] of r.path) if (mapRU[i] < 0) mapRU[i] = j;
    let hit = 0;
    const missing = [];
    for (const [a, b] of pR) {
      const ja = mapRU[a - vr.start], jb = mapRU[Math.min(b, vr.end) - vr.start];
      const ok = pU.some(([c, d]) => c - vu.start <= jb + 10 && d - vu.start >= ja - 10);
      if (ok) hit++; else missing.push((a - vr.start) * HOP);
    }
    const extra = Math.max(0, pU.length - hit);
    const pauseScore = pR.length || pU.length ? clamp(Math.round(100 * (hit + 0.5) / (pR.length + 0.5 * extra + 0.5)), 0, 100) : 100;

    // 音量：句中音量起伏相關
    const overall = Math.round(0.45 * sim + 0.3 * (tone == null ? sim : tone) + 0.15 * speedScore + 0.1 * pauseScore);

    // 逐句
    const perSentence = [];
    if (refMarks && refMarks.length) {
      const bounds = refMarks.map(t => clamp(Math.round(t / HOP) - vr.start, 0, vr.end - vr.start)).concat([vr.end - vr.start + 1]);
      for (let s = 0; s < refMarks.length; s++) {
        const a = bounds[s], b = bounds[s + 1];
        const seg = r.path.filter(([i]) => i >= a && i < b);
        if (!seg.length) { perSentence.push(null); continue; }
        let d = 0, tp = 0, tdiff = 0;
        for (const [i, j] of seg) {
          d += dist(A[i], B[j]);
          const fr = ref.f0[vr.start + i], fu = usr.f0[vu.start + j];
          if (fr > 0 && fu > 0) { tdiff += Math.abs(semis(fr, mR) - semis(fu, mU)); tp++; }
        }
        const rs = d / seg.length / base;
        const sSim = clamp(Math.round(100 * (0.98 - rs) / (0.98 - 0.5)), 0, 100);
        const sTone = tp > 8 ? clamp(Math.round(100 - (tdiff / tp - 1.2) * 22), 0, 100) : null;
        const ua = (seg[0][1] + vu.start) * HOP, ub = (seg[seg.length - 1][1] + vu.start) * HOP;
        const rsec = (b - a) * HOP, usec = ub - ua;
        perSentence.push({ sim: sSim, tone: sTone, speed: usec / Math.max(0.1, rsec), userStart: ua, userEnd: ub,
          score: Math.round(sTone == null ? sSim : 0.6 * sSim + 0.4 * sTone) });
      }
    }
    return {
      overall, sim, tone, toneDiff, corr, speed, speedScore, pauseScore,
      pausesRef: pR.length, pausesUser: pU.length, missingPauses: missing, extraPauses: extra,
      durRef: durR, durUser: durU,
      refStart: vr.start, refEnd: vr.end, usrStart: vu.start, usrEnd: vu.end,
      refPitch: Array.from(ref.f0).slice(vr.start, vr.end + 1).map(f => f > 0 && mR > 0 ? semis(f, mR) : NaN),
      userPitchWarped: Array.from(warped),
      refDb: Array.from(ref.db).slice(vr.start, vr.end + 1),
      perSentence,
    };
  }

  // ---------- 長錄音：先粗對齊整段，再逐句細比 ----------
  /** 取出第 a～b 框（含）的特徵 */
  function sliceF(F, a, b) {
    a = clamp(a, 0, F.n - 1); b = clamp(b, a, F.n - 1);
    return { n: b - a + 1, db: F.db.slice(a, b + 1), f0: F.f0.slice(a, b + 1), mf: F.mf.slice(a, b + 1) };
  }
  /** 粗對齊：把兩段語音降到約 1200 框做 DTW，回傳「範本第幾框 → 錄音第幾框」的對應 */
  function alignLong(ref, usr) {
    const vr = voiceActivity(ref), vu = voiceActivity(usr);
    const nR = vr.end - vr.start + 1, nU = vu.end - vu.start + 1;
    if (nU * HOP < 0.5) return { error: '錄音裡沒有偵測到聲音。' };
    const k = Math.max(1, Math.ceil(Math.max(nR, nU) / 1200));
    const pool = (F, s, e) => {
      const A = cmvn(F.mf, s, e), out = [];
      for (let i = 0; i < A.length; i += k) {
        const v = new Float32Array(A[0].length); let c = 0;
        for (let j = i; j < Math.min(A.length, i + k); j++) { for (let d = 0; d < v.length; d++) v[d] += A[j][d]; c++; }
        for (let d = 0; d < v.length; d++) v[d] /= c;
        out.push(v);
      }
      return out;
    };
    const A = pool(ref, vr.start, vr.end), B = pool(usr, vu.start, vu.end);
    const r = dtw(A, B);
    if (!r) return { error: '對齊失敗：錄音長度和範本差太多，請確認選的範圍和錄音內容相同。' };
    const sum = new Float64Array(A.length), cnt = new Float64Array(A.length);
    for (const [i, j] of r.path) { sum[i] += j; cnt[i]++; }
    const m = Array.from(sum, (v, i) => cnt[i] ? v / cnt[i] : NaN);
    for (let i = 1; i < m.length; i++) if (isNaN(m[i])) m[i] = m[i - 1];
    /** 範本框 → 錄音框 */
    const map = fr => {
      const x = (fr - vr.start) / k - 0.5;
      if (x <= 0) return vu.start + m[0] * k + x * k;
      if (x >= m.length - 1) return vu.start + (m[m.length - 1] + 0.5) * k + (x - m.length + 1) * k;
      const i = Math.floor(x), t = x - i;
      return vu.start + ((1 - t) * m[i] + t * m[i + 1] + 0.5) * k;
    };
    return { map, ratio: r.mean / baseline(A, B), durRef: nR * HOP, durUser: nU * HOP };
  }
  /**
   * 逐段分析：segs = [[起秒, 迄秒], ...]（範本時間軸）；回傳每段的 compare 結果與它在錄音中的位置（秒）
   * onProgress(0~1) 回報進度
   */
  function analyzeSegments(ref, usr, segs, onProgress) {
    const out = [];
    if (segs.length === 1) {
      const c = compare(ref, usr, null);
      if (c.error) return { error: c.error };
      out.push(Object.assign(c, { refOff: 0, usrOff: 0, userStart: c.usrStart * HOP, userEnd: c.usrEnd * HOP }));
      return { segs: out, ratio: null };
    }
    const al = alignLong(ref, usr);
    if (al.error) return { error: al.error };
    const PAD = Math.round(0.25 / HOP);
    segs.forEach(([a, b], s) => {
      const ra = Math.round(a / HOP), rb = Math.round(b / HOP);
      const ua = Math.max(0, Math.round(al.map(ra)) - PAD), ub = Math.min(usr.n - 1, Math.round(al.map(rb)) + PAD);
      let c = ub - ua > 10 ? compare(sliceF(ref, ra, rb), sliceF(usr, ua, ub), null) : { error: '這句沒有對到錄音' };
      if (c.error) c = { error: c.error };
      else Object.assign(c, { userStart: (ua + c.usrStart) * HOP, userEnd: (ua + c.usrEnd) * HOP });
      c.refOff = ra * HOP; c.usrOff = ua * HOP;
      out.push(c);
      if (onProgress) onProgress((s + 1) / segs.length);
    });
    return { segs: out, ratio: al.ratio, durRef: al.durRef, durUser: al.durUser };
  }

  const api = { SR, HOP, features, compare, voiceActivity, dtw, alignLong, analyzeSegments };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.HakkaDSP = api;
})(typeof self !== 'undefined' ? self : this);
