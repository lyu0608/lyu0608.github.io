/* 分析用背景執行緒：計算特徵、對齊、逐句比較（避免畫面卡住） */
/* global HakkaDSP */
importScripts('dsp.js?v=0.9.0');
self.onmessage = e => {
  const { ref, usr, segs } = e.data;
  const P = (stage, v) => self.postMessage({ progress: stage, v });
  try {
    P('範本特徵', 0);
    const Fr = HakkaDSP.features(ref);
    P('錄音特徵', 0.3);
    const Fu = HakkaDSP.features(usr);
    P('對齊與比較', 0.6);
    const r = HakkaDSP.analyzeSegments(Fr, Fu, segs, v => P('逐句比較', 0.6 + 0.4 * v));
    self.postMessage({ done: r, durUserFile: Fu.n * HakkaDSP.HOP });
  } catch (err) {
    self.postMessage({ done: { error: '分析時發生錯誤：' + (err && err.message || err) } });
  }
};
