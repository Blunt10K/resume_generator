/*
 * Occupation adjacency from ESCO skill profiles. Shared by the browser (window.EscoSimilarity)
 * and the build script (require).
 *
 * Each occupation is a weighted skill vector:
 *   weight(skill) = importance × specificity
 *   importance  = 1 for an essential skill, 0.5 for an optional one
 *   specificity = log(1 + N / occupationsUsingSkill)   (generic skills like "communication" count less)
 * Two occupations are adjacent when their vectors point the same way (cosine similarity, 0–1).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.EscoSimilarity = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ESSENTIAL = 1;
  const OPTIONAL = 0.5;

  function buildIndex(occupations, skillCount) {
    const n = occupations.length;
    const df = new Uint32Array(skillCount);
    for (const o of occupations) {
      for (const s of new Set([...o.e, ...o.o])) df[s]++;
    }
    const idf = new Float64Array(skillCount);
    for (let s = 0; s < skillCount; s++) idf[s] = df[s] ? Math.log(1 + n / df[s]) : 0;

    // Sparse vectors + inverted index (skill -> [occupation, weight])
    const vectors = new Array(n);
    const norms = new Float64Array(n);
    const postings = Array.from({ length: skillCount }, () => []);
    occupations.forEach((o, i) => {
      const v = new Map();
      for (const s of o.o) v.set(s, OPTIONAL * idf[s]);
      for (const s of o.e) v.set(s, ESSENTIAL * idf[s]); // essential wins if listed twice
      let sq = 0;
      for (const [s, w] of v) { sq += w * w; postings[s].push(i, w); }
      vectors[i] = v;
      norms[i] = Math.sqrt(sq) || 1;
    });
    return { occupations, df, idf, vectors, norms, postings };
  }

  // Cosine similarity of one occupation against all others, via the inverted index.
  function scoresFor(index, i) {
    const dots = new Float64Array(index.occupations.length);
    for (const [s, w] of index.vectors[i]) {
      const p = index.postings[s];
      for (let k = 0; k < p.length; k += 2) dots[p[k]] += w * p[k + 1];
    }
    const ni = index.norms[i];
    for (let j = 0; j < dots.length; j++) dots[j] = dots[j] / (ni * index.norms[j]);
    dots[i] = 0;
    return dots;
  }

  function topK(scores, k, filter) {
    const out = [];
    for (let j = 0; j < scores.length; j++) {
      if (scores[j] <= 0 || (filter && !filter(j))) continue;
      out.push([j, scores[j]]);
    }
    out.sort((a, b) => b[1] - a[1]);
    return out.slice(0, k);
  }

  // How a move from occupation `from` to occupation `to` looks in skill terms.
  function compare(index, from, to) {
    const A = index.occupations[from];
    const B = index.occupations[to];
    const have = new Set([...A.e, ...A.o]);
    const bySpecificity = (a, b) => index.idf[b] - index.idf[a];
    const sharedEssential = B.e.filter((s) => have.has(s)).sort(bySpecificity);
    const sharedOptional = B.o.filter((s) => have.has(s)).sort(bySpecificity);
    const missingEssential = B.e.filter((s) => !have.has(s)).sort(bySpecificity);
    return {
      sharedEssential,
      sharedOptional,
      missingEssential,
      // Share of the target's essential skills already covered by the current occupation.
      coverage: B.e.length ? sharedEssential.length / B.e.length : 0,
    };
  }

  return { buildIndex, scoresFor, topK, compare, ESSENTIAL, OPTIONAL };
});
