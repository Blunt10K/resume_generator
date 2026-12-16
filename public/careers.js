(async () => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const pct = (x) => `${Math.round(x * 100)}%`;
  const Sim = window.EscoSimilarity;

  // ===================================================================
  // Data
  // ===================================================================
  let data, schema;
  try {
    [data, schema] = await Promise.all([
      fetch("/esco/esco-data.json", { cache: "no-cache" }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
      fetch("/esco/esco-schema.json", { cache: "no-cache" }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
    ]);
  } catch (e) {
    $("loading").textContent = "Could not load the ESCO data files. Run `npm run build:esco` to generate them.";
    return;
  }

  const occs = data.occupations;
  const skills = data.skills; // [label, type 0 skill|1 knowledge|2 ?, reuse 0..4]
  const N = occs.length;
  const SKILL_TYPE = ["skill / competence", "knowledge", "unspecified"];
  // ESCO splits an occupation's requirements by relation (essential / optional) and by skill type
  // (skills and competences / knowledge). A handful of skills have no type: they get their own group.
  const TYPE_GROUPS = [
    { type: 0, title: "skills and competences" },
    { type: 1, title: "knowledge" },
    { type: 2, title: "skills of unspecified type" },
  ];
  const ofType = (list, type) => list.filter((x) => skills[x][1] === type);
  const isKnowledge = (x) => skills[x][1] === 1;
  const REUSE = ["transversal", "cross-sector", "sector-specific", "occupation-specific", "unspecified"];

  const isco = new Map(data.isco.map(([code, label, parent]) => [code, { code, label, parent }]));
  const majors = data.isco.filter((r) => r[0].length === 1).map((r) => r[0]);
  const palette = ["#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#7f8c8d"];
  const majorColor = Object.fromEntries(majors.map((m, k) => [m, palette[k % palette.length]]));
  const colorOf = (i) => majorColor[occs[i].g[0]] || "#999";

  const index = Sim.buildIndex(occs, skills.length);
  const occById = new Map(occs.map((o, i) => [o.id, i]));
  const children = Array.from({ length: N }, () => []);
  occs.forEach((o, i) => { if (o.p >= 0) children[o.p].push(i); });
  const skillOccs = Array.from({ length: skills.length }, () => ({ e: [], o: [] }));
  occs.forEach((o, i) => { o.e.forEach((s) => skillOccs[s].e.push(i)); o.o.forEach((s) => skillOccs[s].o.push(i)); });
  const bySpecificity = (a, b) => index.idf[b] - index.idf[a];

  // ---- Languages: English search runs in the browser; other languages are searched on the server ----
  const langSelect = $("search-lang");
  let languages = [{ code: "en", name: "English", native: "English" }];
  const langName = (code) => (languages.find((l) => l.code === code) || { name: code }).name;
  let searchLang = localStorage.getItem("careers:lang") || "en";
  fetch("/esco/languages.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).then((d) => {
    if (!d) return;
    languages = d.languages;
    langSelect.innerHTML = `<option value="all">All languages</option>` + languages.map((l) =>
      `<option value="${esc(l.code)}">${esc(l.name)}${l.native !== l.name ? ` · ${esc(l.native)}` : ""}</option>`).join("");
    if (![...langSelect.options].some((o) => o.value === searchLang)) searchLang = "en";
    langSelect.value = searchLang;
    updatePlaceholder();
  }).catch(() => {});
  langSelect.value = searchLang;
  langSelect.addEventListener("change", () => {
    searchLang = langSelect.value;
    localStorage.setItem("careers:lang", searchLang);
    updatePlaceholder();
    renderPanel(); // shows the name in the chosen language
    if (searchInput.value.trim().length >= 2) { searchInput.focus(); searchInput.dispatchEvent(new Event("input")); }
  });
  function updatePlaceholder() {
    $("search").placeholder = searchLang === "en" ? "Search 3,000 occupations or 14,000 skills…"
      : searchLang === "all" ? "Search in any of 28 languages…" : `Search in ${langName(searchLang)}…`;
  }

  // Every name of an occupation or skill in every language, fetched on demand and cached.
  const namesCache = new Map();
  function loadNames(kind, i) {
    const key = `${kind}:${i}`;
    if (!namesCache.has(key)) {
      namesCache.set(key, fetch(`/api/esco/names/${kind}/${i}`).then((r) => {
        if (!r.ok) throw new Error(r.status);
        return r.json();
      }).then((d) => d.names).catch((e) => { namesCache.delete(key); throw e; }));
    }
    return namesCache.get(key);
  }

  let skillDetails = null; // [esco id, description], loaded on demand
  async function loadSkillDetails() {
    if (!skillDetails) skillDetails = fetch("/esco/esco-skills.json", { cache: "no-cache" }).then((r) => r.json()).then((d) => d.skills);
    return skillDetails;
  }

  $("attribution").innerHTML = `${esc(data.meta.attribution.replace(/\s*\(https?:\/\/[^)]+\)/, ""))} ·
    ESCO ${esc(data.meta.version)} · <a href="https://esco.ec.europa.eu" target="_blank" rel="noopener">esco.ec.europa.eu</a> ·
    ${N.toLocaleString()} occupations, ${skills.length.toLocaleString()} skills`;
  $("loading").hidden = true;
  $("search").disabled = false;

  // ===================================================================
  // State & navigation (kept in the URL hash so back/forward and links work)
  // ===================================================================
  const state = {
    view: "map",
    sel: null,          // { kind: "occ" | "skill" | "isco" | "class", id }
    egoOcc: null,       // occupation shown in the Neighbourhood view
    filter: "all",      // adjacent professions: all | pivot (other unit group) | far (other major group)
    adjCount: 15,
    majorsOff: new Set(),
    searchMatches: null,
  };

  function hashFor(sel, view) {
    const p = new URLSearchParams();
    if (sel) p.set(sel.kind, sel.kind === "occ" ? occs[sel.id].id : sel.id);
    if (view && view !== "map") p.set("view", view);
    return "#" + p.toString();
  }

  function navigate(sel, view = state.view) {
    const h = hashFor(sel, view);
    if (location.hash !== h) history.pushState(null, "", h);
    apply(sel, view);
  }

  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    let sel = null;
    if (p.has("occ") && occById.has(p.get("occ"))) sel = { kind: "occ", id: occById.get(p.get("occ")) };
    else if (p.has("skill") && skills[+p.get("skill")]) sel = { kind: "skill", id: +p.get("skill") };
    else if (p.has("isco") && isco.has(p.get("isco"))) sel = { kind: "isco", id: p.get("isco") };
    else if (p.has("class")) sel = { kind: "class", id: p.get("class") };
    return { sel, view: ["map", "ego", "schema"].includes(p.get("view")) ? p.get("view") : "map" };
  }
  window.addEventListener("popstate", () => { const { sel, view } = readHash(); apply(sel, view); });

  function apply(sel, view) {
    state.sel = sel;
    if (sel && sel.kind === "occ") state.egoOcc = sel.id;
    setView(view);
    renderPanel();
    if (sel && sel.kind === "occ" && view === "map") focusMapOn([sel.id, ...adjacent(sel.id).map((a) => a[0])]);
    if (sel && (sel.kind === "skill" || sel.kind === "isco") && view === "map") focusMapOn([...highlightSet()]);
  }

  function setView(view) {
    state.view = view;
    document.querySelectorAll(".views button").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    for (const v of ["map", "ego", "schema"]) $("view-" + v).hidden = v !== view;
    hideTooltip();
    if (view === "map") { resizeMap(); drawMap(); }
    if (view === "ego") renderEgo();
    if (view === "schema") renderSchema();
  }
  document.querySelectorAll(".views button").forEach((b) =>
    b.addEventListener("click", () => navigate(state.sel, b.dataset.view)));

  // ===================================================================
  // Adjacency
  // ===================================================================
  const scoreCache = new Map();
  function scores(i) {
    if (!scoreCache.has(i)) {
      if (scoreCache.size > 200) scoreCache.clear();
      scoreCache.set(i, Sim.scoresFor(index, i));
    }
    return scoreCache.get(i);
  }
  function adjacent(i, k = state.adjCount, filter = state.filter) {
    const g = occs[i].g;
    const f = filter === "pivot" ? (j) => occs[j].g !== g
      : filter === "far" ? (j) => occs[j].g[0] !== g[0]
      : null;
    return Sim.topK(scores(i), k, f);
  }

  // ===================================================================
  // Search
  // ===================================================================
  const occEntries = [];
  occs.forEach((o, i) => {
    occEntries.push({ t: norm(o.l), i, alt: null });
    for (const a of o.a) occEntries.push({ t: norm(a), i, alt: a });
  });
  const skillEntries = skills.map((s, i) => ({ t: norm(s[0]), i }));

  function matchScore(text, q, tokens) {
    if (text === q) return 100;
    if (text.startsWith(q)) return 80;
    if (text.includes(" " + q)) return 60;
    if (text.includes(q)) return 40;
    if (tokens.length > 1 && tokens.every((t) => text.includes(t))) return 25;
    return 0;
  }

  function runSearch(raw) {
    const q = norm(raw).trim().replace(/\s+/g, " ");
    if (q.length < 2) return null;
    const tokens = q.split(" ");
    const bestOcc = new Map();
    for (const e of occEntries) {
      let s = matchScore(e.t, q, tokens);
      if (!s) continue;
      s += e.alt ? 0 : 5;
      s -= e.t.length / 100;
      const cur = bestOcc.get(e.i);
      if (!cur || s > cur.s) bestOcc.set(e.i, { s, alt: e.alt });
    }
    const occHits = [...bestOcc].sort((a, b) => b[1].s - a[1].s);
    const skillHits = [];
    for (const e of skillEntries) {
      const s = matchScore(e.t, q, tokens);
      if (s) skillHits.push([e.i, s - e.t.length / 100]);
    }
    skillHits.sort((a, b) => b[1] - a[1]);
    return { q, tokens, occHits, skillHits, matched: new Set(occHits.map((h) => h[0])) };
  }

  function highlight(label, q) {
    const i = norm(label).indexOf(q);
    if (i < 0 || label.length !== norm(label).length) return esc(label);
    return esc(label.slice(0, i)) + "<mark>" + esc(label.slice(i, i + q.length)) + "</mark>" + esc(label.slice(i + q.length));
  }

  const searchInput = $("search");
  const resultsEl = $("search-results");
  let options = [];
  let active = -1;

  function renderResults(r) {
    options = [];
    if (!r) { closeResults(); return; }
    const parts = [];
    const occTop = r.occHits.slice(0, 8);
    const skillTop = r.skillHits.slice(0, 6);
    const occTotal = r.occTotal ?? r.occHits.length, skillTotal = r.skillTotal ?? r.skillHits.length;
    // Remote hits: show the label that matched (in its language) with the English name beside it.
    const VIA = { hidden: "search term", former: "former name" };
    const remoteRow = (h, english) => {
      const sameAsEnglish = h.lang === "en" && h.label === english;
      const note = VIA[h.via] ? `<span class="via">${VIA[h.via]}</span>` : "";
      return `<span class="lang" title="${esc(langName(h.lang))}">${esc(h.lang)}</span>
        <span dir="auto">${highlight(h.label, r.q)}</span>${note}
        <span class="sub">${sameAsEnglish ? "" : "→ " + esc(english)}</span>`;
    };
    if (occTop.length) {
      parts.push(`<li class="group" role="presentation">Occupations · ${occTotal.toLocaleString()} match${occTotal === 1 ? "" : "es"}</li>`);
      for (const [i, h] of occTop) {
        const o = occs[i];
        options.push({ kind: "occ", id: i });
        parts.push(`<li class="opt" role="option" id="opt-${options.length - 1}" data-k="${options.length - 1}">
          ${r.remote ? remoteRow(h, o.l) : `<span>${highlight(o.l, r.q)}</span>
          <span class="sub">${h.alt ? "also: " + highlight(h.alt, r.q) : esc((isco.get(o.g) || {}).label || "")}</span>`}</li>`);
      }
    }
    if (skillTop.length) {
      parts.push(`<li class="group" role="presentation">Skills and knowledge · ${skillTotal.toLocaleString()} match${skillTotal === 1 ? "" : "es"}</li>`);
      for (const [i, h] of skillTop) {
        options.push({ kind: "skill", id: i });
        const n = skillOccs[i].e.length + skillOccs[i].o.length;
        const kindTag = isKnowledge(i) ? '<span class="kind">knowledge</span>' : "";
        parts.push(`<li class="opt" role="option" id="opt-${options.length - 1}" data-k="${options.length - 1}">
          ${r.remote ? remoteRow(h, skills[i][0]) + kindTag : `<span>${highlight(skills[i][0], r.q)}</span>${kindTag}<span class="sub">${n} occupation${n === 1 ? "" : "s"}</span>`}</li>`);
      }
    }
    if (r.withdrawn && r.withdrawn.length) {
      parts.push(`<li class="group" role="presentation">Withdrawn from ESCO</li>`);
      for (const w of r.withdrawn) {
        const portal = `https://esco.ec.europa.eu/en/classification/${w.kind === "occ" ? "occupation" : "skills"}?uri=${encodeURIComponent(w.uri)}`;
        parts.push(`<li class="withdrawn"><span class="lang">${esc(w.lang)}</span><span dir="auto">${highlight(w.label, r.q)}</span>
          <span class="sub">obsolete ${w.kind === "occ" ? "occupation" : "skill"}, no replacement · <a href="${portal}" target="_blank" rel="noopener">ESCO portal ↗</a></span></li>`);
      }
    }
    if (!options.length && !(r.withdrawn && r.withdrawn.length)) parts.push(`<li class="none">No occupations or skills match “${esc(searchInput.value)}”${searchLang === "en" ? "" : ` in ${searchLang === "all" ? "any language" : esc(langName(searchLang))}`}.</li>`);
    resultsEl.innerHTML = parts.join("");
    resultsEl.hidden = false;
    $("search-box").setAttribute("aria-expanded", "true");
    setActive(options.length ? 0 : -1);
  }

  function setActive(k) {
    active = k;
    resultsEl.querySelectorAll(".opt").forEach((el) => el.classList.toggle("active", +el.dataset.k === k));
    searchInput.setAttribute("aria-activedescendant", k >= 0 ? `opt-${k}` : "");
    const el = resultsEl.querySelector(`[data-k="${k}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }

  function closeResults() {
    resultsEl.hidden = true;
    $("search-box").setAttribute("aria-expanded", "false");
    if (state.searchMatches) { state.searchMatches = null; drawMap(); }
  }

  function choose(k) {
    const opt = options[k];
    if (!opt) return;
    closeResults();
    searchInput.blur();
    const view = opt.kind === "occ" && state.view === "schema" ? "map" : (state.view === "schema" ? "map" : state.view);
    navigate({ kind: opt.kind, id: opt.id }, view);
  }

  // Server search (other languages): returns the best-matching label per occupation/skill.
  let searchSeq = 0;
  let searchAbort = null;
  async function runRemoteSearch(raw, lang) {
    const seq = ++searchSeq;
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const q = norm(raw).trim().replace(/\s+/g, " ");
    if (q.length < 2) return null;
    if (resultsEl.hidden || !options.length) {
      resultsEl.innerHTML = `<li class="status">Searching ${lang === "all" ? "all languages" : esc(langName(lang))}…</li>`;
      resultsEl.hidden = false;
    }
    try {
      const r = await fetch(`/api/esco/search?q=${encodeURIComponent(raw.trim())}&lang=${encodeURIComponent(lang)}`, { signal: searchAbort.signal });
      if (!r.ok) throw new Error(r.status);
      const d = await r.json();
      if (seq !== searchSeq) return undefined; // a newer search has started
      return {
        q: d.q, tokens: d.q.split(" "), remote: true,
        occHits: d.occ.map((h) => [h.i, h]), occTotal: d.occTotal,
        skillHits: d.skill.map((h) => [h.i, h]), skillTotal: d.skillTotal,
        matched: new Set(d.matchedOcc),
        withdrawn: d.withdrawn || [],
      };
    } catch (e) {
      if (e.name === "AbortError" || seq !== searchSeq) return undefined;
      return { error: true };
    }
  }

  let searchTimer;
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const lang = searchLang;
    searchTimer = setTimeout(async () => {
      // The server indexes every name ESCO has (alternative, hidden and former names, in every language).
      // If it can't be reached, English falls back to the in-browser index of main and alternative names.
      let r = await runRemoteSearch(searchInput.value, lang);
      if (r === undefined) return;
      if (r && r.error && lang === "en") r = runSearch(searchInput.value);
      if (r && r.error) {
        options = [];
        resultsEl.innerHTML = '<li class="none">Search in other languages is unavailable right now.</li>';
        resultsEl.hidden = false;
        return;
      }
      state.searchMatches = r ? r.matched : null;
      renderResults(r);
      if (state.view === "map") drawMap();
    }, 120);
  });
  searchInput.addEventListener("focus", () => { if (searchInput.value.trim().length >= 2) searchInput.dispatchEvent(new Event("input")); });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (options.length) setActive((active + 1) % options.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (options.length) setActive((active - 1 + options.length) % options.length); }
    else if (e.key === "Enter") { e.preventDefault(); choose(active >= 0 ? active : 0); }
    else if (e.key === "Escape") { closeResults(); searchInput.blur(); }
  });
  resultsEl.addEventListener("mousedown", (e) => { // mousedown: fires before the input loses focus
    const li = e.target.closest(".opt");
    if (li) { e.preventDefault(); choose(+li.dataset.k); }
  });
  searchInput.addEventListener("blur", () => setTimeout(closeResults, 100));
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== searchInput && !/input|select|textarea/i.test(document.activeElement.tagName)) {
      e.preventDefault();
      searchInput.focus();
    }
  });

  // ===================================================================
  // Side panel
  // ===================================================================
  const panel = $("panel");
  const introHTML = panel.innerHTML;

  function iscoChain(code) {
    const chain = [];
    for (let c = code; c; c = (isco.get(c) || {}).parent) { if (isco.has(c)) chain.unshift(isco.get(c)); else break; }
    return chain;
  }
  const crumbs = (code) => `<div class="crumbs">${iscoChain(code).map((g) =>
    `<button type="button" data-isco="${esc(g.code)}" title="ISCO-08 ${esc(g.code)}">${esc(g.label)}</button>`
  ).join('<span class="sep">›</span>')}</div>`;

  function chips(list, cls = "", limit = 18, key = "") {
    const shown = list.slice(0, limit);
    const more = list.length - shown.length;
    return `<div class="chips" data-key="${key}">${shown.map((s) =>
      `<button type="button" class="chip ${cls}${isKnowledge(s) ? " kn" : ""}" data-skill="${s}" title="${esc(SKILL_TYPE[skills[s][1]])} · ${esc(REUSE[skills[s][2]])}">${esc(skills[s][0])}</button>`
    ).join("")}${more > 0 ? `<button type="button" class="chip more" data-more="${key}">+${more} more</button>` : ""}</div>`;
  }

  // ---- Names: English alternative labels, plus every other language on demand ----
  function namesSection(kind, i, englishAlts) {
    const alts = englishAlts || [];
    return `<div class="names" id="names" data-kind="${kind}" data-i="${i}">
      <div class="aka" id="names-en">${alts.length ? `Also known as (${alts.length}):` : ""}</div>
      ${alts.length ? `<div class="alt-chips">${alts.map((a) => `<span>${esc(a)}</span>`).join("")}</div>` : ""}
      <details id="names-all"${openNames ? " open" : ""}><summary>Names in other languages</summary>
        <div id="names-table"><p class="muted">Loading…</p></div></details>
    </div>`;
  }
  let openNames = false;
  const extraNames = (n) =>
    (n.former.length ? `<div class="former"><span class="muted">Formerly:</span> ${n.former.map(esc).join(" · ")}</div>` : "") +
    (n.hidden.length ? `<div class="hidden-terms"><span class="muted">Also found by:</span> ${n.hidden.map(esc).join(" · ")}</div>` : "");

  async function fillNames(kind, i) {
    const details = $("names-all");
    if (details) details.addEventListener("toggle", () => { openNames = details.open; });
    let list;
    try { list = await loadNames(kind, i); } catch {
      if ($("names-table")) $("names-table").innerHTML = '<p class="muted">Could not load names in other languages.</p>';
      return;
    }
    const sel = state.sel;
    if (!sel || sel.kind !== kind || sel.id !== i || !$("names")) return; // selection moved on

    // Skills: English alternative labels come from the server (they're not in the main data file).
    const en = list.find((n) => n.lang === "en");
    if (kind === "skill" && en && en.alt.length) {
      $("names-en").textContent = `Also known as (${en.alt.length}):`;
      $("names-en").insertAdjacentHTML("afterend", `<div class="alt-chips">${en.alt.map((a) => `<span>${esc(a)}</span>`).join("")}</div>`);
    }
    // Name in the chosen search language under the title.
    const local = searchLang !== "en" && searchLang !== "all" && list.find((n) => n.lang === searchLang);
    if (local && $("local-name")) $("local-name").innerHTML = `<span class="muted">${esc(local.name)}:</span> ${esc(local.pref || local.alt[0])}`;

    // English search terms and former names (hidden labels and replaced concepts).
    if (en && (en.hidden.length || en.former.length)) $("names-en").parentElement.querySelector("details")
      .insertAdjacentHTML("beforebegin", `<div class="aka extra-names">${extraNames(en)}</div>`);
    const others = list.filter((n) => n.lang !== "en")
      .sort((a, b) => (b.lang === searchLang) - (a.lang === searchLang) || a.name.localeCompare(b.name));
    $("names-all").querySelector("summary").textContent = `Names in ${others.length} other languages`;
    $("names-table").innerHTML = others.length ? `<table>${others.map((n) => `
      <tr class="${n.lang === searchLang ? "current" : ""}">
        <td class="lang-name" title="${esc(n.native)}">${esc(n.name)}</td>
        <td dir="auto">${n.pref ? `<div class="pref">${esc(n.pref)}</div>` : ""}${n.alt.length ? `<div class="alts">${n.alt.map(esc).join(" · ")}</div>` : ""}${extraNames(n)}</td>
      </tr>`).join("")}</table>` : '<p class="muted">ESCO has no translations for this one.</p>';
  }

  // Chips grouped by skill type, e.g. "Shared skills and competences (12)" + "Shared knowledge (5)".
  function typedGroups(prefix, list, cls, limitFor, keyFor, suffix = "") {
    return TYPE_GROUPS.map(({ type, title }) => {
      const items = ofType(list, type);
      if (!items.length) return "";
      return `<h4 class="type-${type}">${prefix} ${title}${suffix} (${items.length})</h4>${chips(items, cls, limitFor(type), keyFor(type))}`;
    }).join("");
  }

  // The four ESCO requirement groups (plus an "unspecified" one only when it occurs).
  function requirementSections(ess, opt, lim) {
    const section = (rel, list, cls, n) => TYPE_GROUPS.map(({ type, title }) => {
      const items = ofType(list, type);
      if (!items.length && type === 2) return "";
      const label = `${rel} ${title}`;
      return `<h3 class="req type-${type}">${label.charAt(0).toUpperCase() + label.slice(1)} (${items.length})</h3>
        ${items.length ? chips(items, cls, lim(`${rel}${type}`, n), `${rel}${type}`) : '<p class="muted">None listed.</p>'}`;
    }).join("");
    return section("essential", ess, "ess", 24) + section("optional", opt, "", 18);
  }

  const expandedChips = new Set();
  const expandedAdj = new Set();

  function renderPanel() {
    const sel = state.sel;
    if (!sel) { panel.innerHTML = introHTML; return; }
    if (sel.kind === "occ") return renderOccPanel(sel.id);
    if (sel.kind === "skill") return renderSkillPanel(sel.id);
    if (sel.kind === "isco") return renderIscoPanel(sel.id);
    if (sel.kind === "class") return renderClassPanel(sel.id);
  }

  function occLink(i, sub = "") {
    return `<li><button type="button" data-occ="${i}"><span class="dot" style="background:${colorOf(i)}"></span>
      <span>${esc(occs[i].l)}</span>${sub ? `<span class="sub">${sub}</span>` : ""}</button></li>`;
  }

  function renderOccPanel(i) {
    const o = occs[i];
    const adj = adjacent(i);
    const ess = [...o.e].sort(bySpecificity);
    const opt = [...o.o].sort(bySpecificity);
    const uri = `http://data.europa.eu/esco/occupation/${o.id}`;
    const lim = (key, n) => (expandedChips.has(`${i}:${key}`) ? Infinity : n);

    const adjHTML = adj.map(([j, s]) => {
      const c = Sim.compare(index, i, j);
      const same = occs[j].g === o.g;
      const far = occs[j].g[0] !== o.g[0];
      const open = expandedAdj.has(`${i}:${j}`);
      return `<li class="${open ? "open" : ""}">
        <button type="button" class="adj-head" data-adj="${j}" aria-expanded="${open}">
          <span class="adj-name">${esc(occs[j].l)}</span>
          <span class="adj-score" title="Skill similarity">${pct(s)}</span>
          <span class="adj-meta">
            <span>covers ${pct(c.coverage)} of its essential skills</span>
            ${same ? '<span class="badge same">same group</span>' : far ? '<span class="badge pivot">career pivot</span>' : ""}
          </span>
          <span class="bar"><span style="width:${Math.round(s * 100)}%;background:${colorOf(j)}"></span></span>
        </button>
        ${open ? `<div class="adj-body">
          <div class="muted">${esc((isco.get(occs[j].g) || {}).label || "")} · ESCO ${esc(occs[j].c)}</div>
          ${typedGroups("Shared", [...c.sharedEssential, ...c.sharedOptional], "ess", (k) => lim(`sh${k}${j}`, 10), (k) => `sh${k}${j}`)
            || '<h4>Shared</h4><p class="muted">No skills or knowledge in common.</p>'}
          ${typedGroups("Essential", c.missingEssential, "gap", (k) => lim(`gap${k}${j}`, 10), (k) => `gap${k}${j}`, " to add")
            || '<h4>Essential skills and knowledge to add</h4><p class="muted">None: everything essential is already covered.</p>'}
          <div class="adj-actions">
            <button type="button" class="btn primary" data-occ="${j}">Explore ${esc(occs[j].l)}</button>
            <button type="button" class="btn" data-ego="${j}">Show neighbourhood</button>
          </div>
        </div>` : ""}
      </li>`;
    }).join("");

    panel.innerHTML = `
      <div class="kicker">Occupation · ESCO ${esc(o.c)}</div>
      <h2>${esc(o.l)}</h2>
      <div class="local-name" id="local-name" dir="auto"></div>
      ${crumbs(o.g)}
      <p class="desc clamped" id="occ-desc">${esc(o.d)}</p>
      ${o.d.length > 260 ? '<button type="button" class="link" id="desc-more">Read more</button>' : ""}
      ${namesSection("occ", i, o.a)}
      <p><a class="ext" href="https://esco.ec.europa.eu/en/classification/occupation?uri=${encodeURIComponent(uri)}" target="_blank" rel="noopener">Open on the ESCO portal ↗</a></p>
      ${o.p >= 0 ? `<h3>Broader occupation</h3><ul class="occ-list">${occLink(o.p)}</ul>` : ""}
      ${children[i].length ? `<h3>More specific occupations</h3><ul class="occ-list">${children[i].map((c) => occLink(c)).join("")}</ul>` : ""}

      <h3>Adjacent professions</h3>
      <div class="controls-row">
        <select id="adj-filter" aria-label="Which professions to include">
          <option value="all"${state.filter === "all" ? " selected" : ""}>All professions</option>
          <option value="pivot"${state.filter === "pivot" ? " selected" : ""}>Outside its ISCO unit group</option>
          <option value="far"${state.filter === "far" ? " selected" : ""}>Outside its major group (career pivots)</option>
        </select>
        <select id="adj-count" aria-label="How many to show">
          ${[10, 15, 25, 40].map((n) => `<option value="${n}"${state.adjCount === n ? " selected" : ""}>Top ${n}</option>`).join("")}
        </select>
        <button type="button" class="btn" data-ego="${i}">Graph</button>
      </div>
      <ul class="adj">${adjHTML || '<li class="muted" style="padding:8px">No similar occupations found.</li>'}</ul>

      ${requirementSections(ess, opt, lim)}
      <p class="muted" style="margin-top:12px;font-size:12px">
        <span class="chip sample">skill or competence</span> <span class="chip sample kn">knowledge</span>
        Each group is ordered from most to least specific.</p>`;

    fillNames("occ", i);
    const more = $("desc-more");
    if (more) more.addEventListener("click", () => { $("occ-desc").classList.toggle("clamped"); more.textContent = $("occ-desc").classList.contains("clamped") ? "Read more" : "Show less"; });
    $("adj-filter").addEventListener("change", (e) => { state.filter = e.target.value; refreshAfterAdjChange(); });
    $("adj-count").addEventListener("change", (e) => { state.adjCount = +e.target.value; refreshAfterAdjChange(); });
  }

  function refreshAfterAdjChange() {
    renderPanel();
    if (state.view === "map") drawMap();
    if (state.view === "ego") renderEgo();
  }

  async function renderSkillPanel(s) {
    const [label, type, reuse] = skills[s];
    const e = [...skillOccs[s].e].sort((a, b) => occs[a].l.localeCompare(occs[b].l));
    const o = [...skillOccs[s].o].sort((a, b) => occs[a].l.localeCompare(occs[b].l));
    const cap = (list, key) => (expandedChips.has(`s${s}:${key}`) ? list : list.slice(0, 30));
    const moreBtn = (list, key) => list.length > 30 && !expandedChips.has(`s${s}:${key}`)
      ? `<button type="button" class="link" data-more="${key}">Show all ${list.length}</button>` : "";
    panel.innerHTML = `
      <div class="kicker">${type === 1 ? "Knowledge" : type === 0 ? "Skill or competence" : "Skill (type not specified)"} · ${esc(REUSE[reuse])}</div>
      <h2>${esc(label)}</h2>
      <div class="local-name" id="local-name" dir="auto"></div>
      ${namesSection("skill", s, null)}
      <p class="desc" id="skill-desc"><span class="muted">Loading description…</span></p>
      <p id="skill-link"></p>
      <p class="muted">Used by ${e.length + o.length} occupation${e.length + o.length === 1 ? "" : "s"}${state.view === "map" ? " (highlighted on the map)" : ""}.</p>
      <h3>Essential ${type === 1 ? "knowledge" : type === 0 ? "skill or competence" : "skill"} for (${e.length})</h3>
      <ul class="occ-list">${cap(e, "e").map((i) => occLink(i)).join("") || '<li class="muted">None</li>'}</ul>${moreBtn(e, "e")}
      <h3>Optional ${type === 1 ? "knowledge" : type === 0 ? "skill or competence" : "skill"} for (${o.length})</h3>
      <ul class="occ-list">${cap(o, "o").map((i) => occLink(i)).join("") || '<li class="muted">None</li>'}</ul>${moreBtn(o, "o")}`;
    fillNames("skill", s);
    const details = await loadSkillDetails();
    if (state.sel && state.sel.kind === "skill" && state.sel.id === s && $("skill-desc")) {
      const [id, desc] = details[s] || [];
      $("skill-desc").textContent = desc || "No English description in ESCO.";
      if (id) {
        const uri = `http://data.europa.eu/esco/skill/${id}`;
        $("skill-link").innerHTML = `<a class="ext" href="https://esco.ec.europa.eu/en/classification/skills?uri=${encodeURIComponent(uri)}" target="_blank" rel="noopener">Open on the ESCO portal ↗</a>`;
      }
    }
  }

  function renderIscoPanel(code) {
    const g = isco.get(code);
    const members = occs.map((o, i) => i).filter((i) => occs[i].g.startsWith(code)).sort((a, b) => occs[a].l.localeCompare(occs[b].l));
    const sub = data.isco.filter((r) => r[2] === code);
    panel.innerHTML = `
      <div class="kicker">ISCO-08 group ${esc(code)}</div>
      <h2>${esc(g.label)}</h2>
      ${crumbs(g.parent || "")}
      ${sub.length ? `<h3>Sub-groups (${sub.length})</h3><ul class="occ-list">${sub.map((r) =>
        `<li><button type="button" data-isco="${esc(r[0])}"><span class="sub" style="margin:0;min-width:34px">${esc(r[0])}</span><span>${esc(r[1])}</span></button></li>`).join("")}</ul>` : ""}
      <h3>Occupations (${members.length})</h3>
      <ul class="occ-list">${members.slice(0, 200).map((i) => occLink(i, esc(occs[i].c))).join("")}</ul>
      ${members.length > 200 ? `<p class="muted">Showing 200 of ${members.length}. Pick a sub-group to narrow down.</p>` : ""}`;
  }

  // Delegated clicks inside the panel
  panel.addEventListener("click", (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.dataset.try) {
      const r = runSearch(t.dataset.try);
      if (r && r.occHits.length) navigate({ kind: "occ", id: r.occHits[0][0] });
    } else if (t.dataset.adj) {
      const key = `${state.sel.id}:${t.dataset.adj}`;
      expandedAdj.has(key) ? expandedAdj.delete(key) : expandedAdj.add(key);
      const scroll = panel.scrollTop;
      renderPanel();
      panel.scrollTop = scroll;
    } else if (t.dataset.occ) {
      navigate({ kind: "occ", id: +t.dataset.occ }, state.view === "schema" ? "map" : state.view);
      panel.scrollTop = 0;
    } else if (t.dataset.ego) {
      navigate({ kind: "occ", id: +t.dataset.ego }, "ego");
    } else if (t.dataset.skill) {
      navigate({ kind: "skill", id: +t.dataset.skill }, state.view === "ego" || state.view === "schema" ? "map" : state.view);
      panel.scrollTop = 0;
    } else if (t.dataset.isco) {
      navigate({ kind: "isco", id: t.dataset.isco }, "map");
      panel.scrollTop = 0;
    } else if (t.dataset.more) {
      const prefix = state.sel.kind === "skill" ? `s${state.sel.id}` : `${state.sel.id}`;
      expandedChips.add(`${prefix}:${t.dataset.more}`);
      const scroll = panel.scrollTop;
      renderPanel();
      panel.scrollTop = scroll;
    } else if (t.dataset.class) {
      navigate({ kind: "class", id: t.dataset.class }, "schema");
    }
  });

  // ===================================================================
  // Tooltip
  // ===================================================================
  const tip = $("tooltip");
  function showTooltip(html, x, y) {
    tip.innerHTML = html;
    tip.hidden = false;
    const stage = $("stage").getBoundingClientRect();
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(x + 14, stage.width - w - 8) + "px";
    tip.style.top = Math.min(y + 14, stage.height - h - 8) + "px";
  }
  function hideTooltip() { tip.hidden = true; }
  function occTooltip(i, extra = "") {
    const o = occs[i];
    return `<strong>${esc(o.l)}</strong><div class="t-sub">${esc((isco.get(o.g) || {}).label || "")}</div>${extra}`;
  }

  // ===================================================================
  // View 1: Occupation map (canvas, precomputed layout)
  // ===================================================================
  const canvas = $("map-canvas");
  const ctx = canvas.getContext("2d");
  const xy = data.map.xy;
  const X = (i) => xy[2 * i], Y = (i) => xy[2 * i + 1];
  const edges = data.map.edges;
  let mapW = 0, mapH = 0, mapT = d3.zoomIdentity, mapReady = false, mapTouched = false;
  const quadtree = d3.quadtree().x(X).y(Y).addAll(d3.range(N));

  // Centre of each major group, for region labels when zoomed out
  const majorCentres = majors.map((m) => {
    const ids = d3.range(N).filter((i) => occs[i].g[0] === m);
    return { m, n: ids.length, x: d3.mean(ids, X), y: d3.mean(ids, Y), label: isco.get(m).label };
  }).filter((c) => c.n);

  const zoom = d3.zoom().scaleExtent([0.15, 24]).on("zoom", (e) => {
    mapT = e.transform;
    if (e.sourceEvent) mapTouched = true; // the user panned/zoomed: stop auto-fitting on resize
    drawMap();
    hideTooltip();
  });
  d3.select(canvas).call(zoom).on("dblclick.zoom", null);

  function resizeMap() {
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    const dpr = window.devicePixelRatio || 1;
    mapW = r.width; mapH = r.height;
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!mapReady || !mapTouched) {
      mapReady = true;
      const sel = highlightSet();
      fitMap(sel && sel.size ? [...sel] : d3.range(N), false);
    }
  }
  new ResizeObserver(() => { if (state.view === "map") { resizeMap(); drawMap(); } }).observe($("stage"));

  function fitMap(ids, animate = true) {
    if (!ids.length || !mapW) return;
    const xs = ids.map(X), ys = ids.map(Y);
    const [x0, x1] = d3.extent(xs), [y0, y1] = d3.extent(ys);
    const pad = 80;
    const k = Math.min(8, Math.min((mapW - pad * 2) / Math.max(x1 - x0, 40), (mapH - pad * 2) / Math.max(y1 - y0, 40)));
    const t = d3.zoomIdentity.translate(mapW / 2, mapH / 2).scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
    const sel = d3.select(canvas);
    (animate ? sel.transition().duration(650) : sel).call(zoom.transform, t);
  }
  function focusMapOn(ids) { if (state.view === "map" && ids.length) fitMap(ids); }

  // Which occupations to emphasise, based on the current selection
  function highlightSet() {
    const sel = state.sel;
    if (!sel) return null;
    if (sel.kind === "occ") return new Set([sel.id, ...adjacent(sel.id).map((a) => a[0])]);
    if (sel.kind === "skill") return new Set([...skillOccs[sel.id].e, ...skillOccs[sel.id].o]);
    if (sel.kind === "isco") return new Set(d3.range(N).filter((i) => occs[i].g.startsWith(sel.id)));
    return null;
  }

  function drawMap() {
    if (state.view !== "map" || !mapW) return;
    const t = mapT;
    ctx.clearRect(0, 0, mapW, mapH);
    const hl = state.searchMatches || highlightSet();
    const visible = (i) => !state.majorsOff.has(occs[i].g[0]);
    const r = 2.6 / Math.sqrt(t.k);

    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.scale(t.k, t.k);

    // Edges
    ctx.lineWidth = 0.7 / t.k;
    ctx.strokeStyle = hl ? "rgba(148,163,184,0.07)" : "rgba(148,163,184,0.28)";
    ctx.beginPath();
    for (const [a, b] of edges) {
      if (!visible(a) || !visible(b)) continue;
      ctx.moveTo(X(a), Y(a)); ctx.lineTo(X(b), Y(b));
    }
    ctx.stroke();

    // Links from the selected occupation to its adjacent professions
    const focus = state.sel && state.sel.kind === "occ" && !state.searchMatches ? state.sel.id : null;
    let adj = [];
    if (focus != null) {
      adj = adjacent(focus);
      for (const [j, s] of adj) {
        ctx.strokeStyle = `rgba(15,94,115,${0.25 + s * 0.7})`;
        ctx.lineWidth = (0.8 + s * 3) / t.k;
        ctx.beginPath(); ctx.moveTo(X(focus), Y(focus)); ctx.lineTo(X(j), Y(j)); ctx.stroke();
      }
    }

    // Nodes, batched by colour
    for (const m of majors) {
      if (state.majorsOff.has(m)) continue;
      ctx.fillStyle = majorColor[m];
      ctx.globalAlpha = hl ? 0.18 : 0.9;
      ctx.beginPath();
      for (let i = 0; i < N; i++) {
        if (occs[i].g[0] !== m || (hl && hl.has(i))) continue;
        ctx.moveTo(X(i) + r, Y(i)); ctx.arc(X(i), Y(i), r, 0, 2 * Math.PI);
      }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (hl) {
      ctx.lineWidth = 1.2 / t.k;
      ctx.strokeStyle = "#fff";
      for (const i of hl) {
        if (!visible(i)) continue;
        const rr = i === focus ? r * 2.6 : r * 1.5;
        ctx.fillStyle = colorOf(i);
        ctx.beginPath(); ctx.arc(X(i), Y(i), rr, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
      }
    }
    ctx.restore();

    // Labels (screen space)
    ctx.font = "11px -apple-system, Segoe UI, sans-serif";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    const label = (text, x, y, bold, colour = "#1f2937") => {
      ctx.font = `${bold ? "600 12px" : "11px"} -apple-system, Segoe UI, sans-serif`;
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(255,255,255,0.92)"; ctx.strokeText(text, x, y);
      ctx.fillStyle = colour; ctx.fillText(text, x, y);
    };
    const sx = (i) => t.applyX(X(i)), sy = (i) => t.applyY(Y(i));

    if (t.k < 1.3 && !hl) {
      ctx.textAlign = "center";
      for (const c of majorCentres) {
        if (state.majorsOff.has(c.m)) continue;
        label(c.label, t.applyX(c.x), t.applyY(c.y), true, majorColor[c.m]);
      }
    }
    ctx.textAlign = "left";
    const placed = [];
    const free = (x, y, w) => !placed.some((p) => Math.abs(p.y - y) < 13 && x < p.x + p.w && x + w > p.x);
    const place = (i, bold) => {
      const x = sx(i) + 6, y = sy(i);
      if (x < -50 || x > mapW || y < 0 || y > mapH) return;
      const w = ctx.measureText(occs[i].l).width + 4;
      if (!bold && !free(x, y, w)) return;
      placed.push({ x, y, w });
      label(occs[i].l, x, y, bold);
    };
    if (focus != null) { place(focus, true); adj.forEach(([j]) => place(j, false)); }
    else if (hl && hl.size <= 60) [...hl].forEach((i) => visible(i) && place(i, false));
    if (t.k > 2.2) {
      let n = 0;
      for (let i = 0; i < N && n < 300; i++) {
        if (!visible(i) || (hl && !hl.has(i))) continue;
        const x = sx(i), y = sy(i);
        if (x < 0 || x > mapW || y < 0 || y > mapH) continue;
        place(i, false); n++;
      }
    }
  }

  function mapHit(event) {
    const [mx, my] = d3.pointer(event, canvas);
    const [wx, wy] = mapT.invert([mx, my]);
    const i = quadtree.find(wx, wy, 10 / mapT.k);
    return i != null && !state.majorsOff.has(occs[i].g[0]) ? { i, mx, my } : null;
  }
  canvas.addEventListener("mousemove", (e) => {
    const h = mapHit(e);
    canvas.style.cursor = h ? "pointer" : "grab";
    if (!h) return hideTooltip();
    let extra = "";
    if (state.sel && state.sel.kind === "occ" && h.i !== state.sel.id) {
      extra = `<div>${pct(scores(state.sel.id)[h.i])} similar to ${esc(occs[state.sel.id].l)}</div>`;
    }
    showTooltip(occTooltip(h.i, extra), h.mx, h.my);
  });
  canvas.addEventListener("mouseleave", hideTooltip);
  canvas.addEventListener("click", (e) => {
    const h = mapHit(e);
    if (h) navigate({ kind: "occ", id: h.i }, "map");
  });

  // Legend: click a major group to hide/show it
  function renderLegend() {
    $("map-legend").innerHTML = `<h4>ISCO major groups</h4>${majors.map((m) => {
      const n = majorCentres.find((c) => c.m === m)?.n || 0;
      return `<button type="button" data-major="${m}" class="${state.majorsOff.has(m) ? "off" : ""}" title="Click to hide or show">
        <span class="dot" style="background:${majorColor[m]}"></span>${esc(isco.get(m).label)} <span class="muted">(${n})</span></button>`;
    }).join("")}`;
  }
  $("map-legend").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-major]");
    if (!b) return;
    const m = b.dataset.major;
    state.majorsOff.has(m) ? state.majorsOff.delete(m) : state.majorsOff.add(m);
    renderLegend();
    drawMap();
  });
  renderLegend();

  // ===================================================================
  // View 2: Neighbourhood graph (SVG, live force layout)
  // ===================================================================
  const egoSvg = d3.select("#ego-svg");
  const egoRoot = egoSvg.append("g");
  egoSvg.call(d3.zoom().scaleExtent([0.3, 4]).on("zoom", (e) => egoRoot.attr("transform", e.transform)));
  let egoSim = null;
  $("ego-skills").addEventListener("change", renderEgo);
  $("ego-count").addEventListener("change", renderEgo);

  function renderEgo() {
    if (state.view !== "ego") return;
    const i = state.egoOcc;
    $("ego-empty").hidden = i != null;
    egoRoot.selectAll("*").remove();
    if (egoSim) egoSim.stop();
    if (i == null) return;

    const { width, height } = $("ego-svg").getBoundingClientRect();
    egoSvg.attr("viewBox", [-width / 2, -height / 2, width, height]);

    const adj = adjacent(i, +$("ego-count").value);
    const nodes = [{ id: `o${i}`, occ: i, kind: "center", fx: 0, fy: 0, r: 20 }];
    const links = [];
    for (const [j, s] of adj) {
      nodes.push({ id: `o${j}`, occ: j, kind: "occ", s, r: 6 + s * 16 });
      links.push({ source: `o${i}`, target: `o${j}`, kind: "main", s });
    }
    // Links between neighbours that are also similar to each other
    for (let a = 0; a < adj.length; a++) {
      const sa = scores(adj[a][0]);
      for (let b = a + 1; b < adj.length; b++) {
        const s = sa[adj[b][0]];
        if (s >= 0.3) links.push({ source: `o${adj[a][0]}`, target: `o${adj[b][0]}`, kind: "peer", s });
      }
    }
    // Shared skills: those the centre shares with the most neighbours, most specific first
    if ($("ego-skills").checked) {
      const centreSkills = new Set([...occs[i].e, ...occs[i].o]);
      const count = new Map();
      for (const [j] of adj) for (const s of new Set([...occs[j].e, ...occs[j].o])) if (centreSkills.has(s)) count.set(s, (count.get(s) || 0) + 1);
      const top = [...count].filter(([, c]) => c >= 2)
        .sort((a, b) => b[1] * index.idf[b[0]] - a[1] * index.idf[a[0]]).slice(0, 14);
      for (const [s] of top) {
        nodes.push({ id: `s${s}`, skill: s, kind: "skill", r: 5 });
        links.push({ source: `o${i}`, target: `s${s}`, kind: "skill" });
        for (const [j] of adj) if (occs[j].e.includes(s) || occs[j].o.includes(s)) links.push({ source: `o${j}`, target: `s${s}`, kind: "skill" });
      }
    }

    const link = egoRoot.append("g").selectAll("line").data(links).join("line")
      .attr("class", (d) => "g-link" + (d.kind === "peer" ? " peer" : d.kind === "skill" ? " skill" : ""))
      .attr("stroke-width", (d) => (d.kind === "main" ? 1 + d.s * 6 : 1));

    const node = egoRoot.append("g").selectAll("g").data(nodes).join("g")
      .attr("class", (d) => "g-node " + d.kind);
    node.filter((d) => d.kind !== "skill").append("circle")
      .attr("r", (d) => d.r).attr("fill", (d) => colorOf(d.occ)).attr("stroke", "#fff").attr("stroke-width", 1.5);
    // Skills and competences: grey squares. Knowledge: violet diamonds.
    node.filter((d) => d.kind === "skill").append("rect")
      .attr("x", -5).attr("y", -5).attr("width", 10).attr("height", 10).attr("rx", (d) => (isKnowledge(d.skill) ? 1 : 2))
      .attr("transform", (d) => (isKnowledge(d.skill) ? "rotate(45)" : null))
      .attr("fill", (d) => (isKnowledge(d.skill) ? "#ede9fe" : "#e5e7eb"))
      .attr("stroke", (d) => (isKnowledge(d.skill) ? "#8b5cf6" : "#9ca3af"));
    node.append("text")
      .attr("x", (d) => (d.kind === "center" ? 0 : d.r + 4))
      .attr("y", (d) => (d.kind === "center" ? d.r + 15 : 4))
      .attr("text-anchor", (d) => (d.kind === "center" ? "middle" : "start"))
      .text((d) => (d.kind === "skill" ? skills[d.skill][0] : occs[d.occ].l + (d.kind === "occ" ? `  ${pct(d.s)}` : "")));

    node.on("click", (e, d) => {
      if (e.defaultPrevented) return;
      if (d.kind === "skill") navigate({ kind: "skill", id: d.skill }, "ego");
      else navigate({ kind: "occ", id: d.occ }, "ego");
    }).on("mousemove", (e, d) => {
      const [x, y] = d3.pointer(e, $("stage"));
      if (d.kind === "skill") {
        const n = adj.filter(([j]) => occs[j].e.includes(d.skill) || occs[j].o.includes(d.skill)).length;
        showTooltip(`<strong>${esc(skills[d.skill][0])}</strong><div class="t-sub">Shared with ${n} of ${adj.length} neighbours · ${esc(SKILL_TYPE[skills[d.skill][1]])}</div>`, x, y);
      } else if (d.kind === "occ") {
        const c = Sim.compare(index, i, d.occ);
        showTooltip(occTooltip(d.occ, `<div>${pct(d.s)} skill similarity · covers ${pct(c.coverage)} of its essential skills · ${c.missingEssential.length} to add</div>`), x, y);
      } else showTooltip(occTooltip(d.occ), x, y);
    }).on("mouseleave", hideTooltip)
      .call(d3.drag()
        .on("start", (e, d) => { if (!e.active) egoSim.alphaTarget(0.2).restart(); d.fx = d.x; d.fy = d.y; })
        .on("drag", (e, d) => { d.fx = e.x; d.fy = e.y; })
        .on("end", (e, d) => { if (!e.active) egoSim.alphaTarget(0); if (d.kind !== "center") { d.fx = null; d.fy = null; } }));

    // Radial layout: closer professions sit nearer the centre; shared skills form an inner ring.
    const maxS = adj.length ? adj[0][1] : 1;
    const minS = adj.length ? adj[adj.length - 1][1] : 0;
    const ring = Math.min(width, height) / 2 - 70;
    const radiusOf = (d) => d.kind === "occ"
      ? ring * (0.55 + 0.45 * (maxS === minS ? 0 : (maxS - d.s) / (maxS - minS)))
      : d.kind === "skill" ? ring * 0.3 : 0;
    // Start each ring evenly spread (most similar at the top, going clockwise) to avoid tangles.
    for (const kind of ["occ", "skill"]) {
      const ringNodes = nodes.filter((d) => d.kind === kind);
      ringNodes.forEach((d, k) => {
        const a = (k / ringNodes.length) * 2 * Math.PI - Math.PI / 2 + (kind === "skill" ? 0.2 : 0);
        d.x = Math.cos(a) * radiusOf(d); d.y = Math.sin(a) * radiusOf(d);
      });
    }
    const labelRadius = (d) => d.kind === "skill" ? Math.min(55, skills[d.skill][0].length * 2.6) : d.r + 10;

    egoSim = d3.forceSimulation(nodes)
      .force("radial", d3.forceRadial(radiusOf).strength((d) => (d.kind === "center" ? 0 : 0.9)))
      .force("link", d3.forceLink(links).id((d) => d.id).strength((d) => (d.kind === "peer" ? 0.03 : 0.01)))
      .force("charge", d3.forceManyBody().strength((d) => (d.kind === "skill" ? -40 : -320)))
      .force("collide", d3.forceCollide(labelRadius).strength(0.9))
      .on("tick", () => {
        link.attr("x1", (d) => d.source.x).attr("y1", (d) => d.source.y).attr("x2", (d) => d.target.x).attr("y2", (d) => d.target.y);
        node.attr("transform", (d) => `translate(${d.x},${d.y})`);
        // Put labels on the outer side of each node
        node.select("text").filter((d) => d.kind !== "center")
          .attr("text-anchor", (d) => (d.x < -4 ? "end" : "start"))
          .attr("x", (d) => (d.x < -4 ? -1 : 1) * ((d.kind === "skill" ? 5 : d.r) + 4));
      });
  }

  // ===================================================================
  // View 3: Data model (ontology classes and relations)
  // ===================================================================
  const schemaSvg = d3.select("#schema-svg");
  const schemaRoot = schemaSvg.append("g");
  const schemaZoom = d3.zoom().scaleExtent([0.15, 3]).on("zoom", (e) => schemaRoot.attr("transform", e.transform));
  schemaSvg.call(schemaZoom);
  schemaSvg.append("defs").html(`
    <marker id="arrow" viewBox="0 -5 10 10" refX="10" refY="0" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,-4L10,0L0,4" fill="#94a3b8"/></marker>
    <marker id="arrow-used" viewBox="0 -5 10 10" refX="10" refY="0" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,-4L10,0L0,4" fill="#0f5e73"/></marker>
    <marker id="arrow-sub" viewBox="0 -5 10 10" refX="10" refY="0" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,-4L10,0L0,4" fill="#fff" stroke="#c4b5fd"/></marker>`);
  let schemaSim = null;
  $("schema-used").addEventListener("change", () => { schemaBuilt = false; renderSchema(); });
  $("schema-sub").addEventListener("change", () => { schemaBuilt = false; renderSchema(); });
  let schemaBuilt = false;

  const PREFIXES = [
    ["http://data.europa.eu/esco/model#", "esco:"], ["http://www.w3.org/2004/02/skos/core#", "skos:"],
    ["http://www.w3.org/2008/05/skos-xl#", "skosxl:"], ["http://purl.org/iso25964/skos-thes#", "thes:"],
    ["http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdf:"], ["http://www.w3.org/2000/01/rdf-schema#", "rdfs:"],
    ["http://xmlns.com/foaf/0.1/", "foaf:"], ["http://www.w3.org/ns/", ""], ["http://www.w3.org/2001/XMLSchema#", "xsd:"],
    ["http://purl.org/dc/terms/", "dct:"],
  ];
  const qname = (u) => { for (const [p, q] of PREFIXES) if (u.startsWith(p)) return q + u.slice(p.length); return u; };
  const classById = new Map(schema.classes.map((c) => [c.id, c]));
  const objProps = schema.properties.filter((p) => p.kind === "object");
  const classLabel = (u) => (classById.get(u) ? classById.get(u).label : qname(u));

  function schemaGraph() {
    const onlyUsed = $("schema-used").checked;
    const showSub = $("schema-sub").checked;
    const links = [];
    for (const p of objProps) {
      if (onlyUsed && !p.count) continue;
      for (const d of p.domain) for (const r of p.range) links.push({ source: d, target: r, prop: p, used: p.count > 0, kind: "rel" });
    }
    if (showSub) {
      for (const c of schema.classes) for (const s of c.sub) {
        if (onlyUsed && !c.count) continue;
        links.push({ source: c.id, target: s, kind: "sub" });
      }
    }
    const ids = new Set();
    for (const c of schema.classes) if (!onlyUsed || c.count) ids.add(c.id);
    for (const l of links) { ids.add(l.source); ids.add(l.target); }
    const nodes = [...ids].map((id) => {
      const c = classById.get(id);
      const label = c ? c.label : qname(id);
      const count = c ? c.count : 0;
      return { id, label, count, external: !c, w: Math.max(label.length * 6.4, count ? 70 : 0) + 18, h: count ? 34 : 22 };
    });
    // Offset parallel edges between the same pair of classes
    const pairCount = new Map();
    for (const l of links) {
      const key = [l.source, l.target].sort().join("|");
      l.k = pairCount.get(key) || 0;
      pairCount.set(key, l.k + 1);
    }
    return { nodes, links };
  }

  function renderSchema() {
    if (state.view !== "schema") return;
    const { width, height } = $("schema-svg").getBoundingClientRect();
    schemaSvg.attr("viewBox", [-width / 2, -height / 2, width, height]);
    if (schemaBuilt) return highlightSchema();
    schemaBuilt = true;
    schemaRoot.selectAll("*").remove();
    if (schemaSim) schemaSim.stop();

    const { nodes, links } = schemaGraph();
    const path = schemaRoot.append("g").selectAll("path").data(links).join("path")
      .attr("class", (d) => "s-link" + (d.kind === "sub" ? " sub" : d.used ? " used" : ""))
      .attr("marker-end", (d) => (d.kind === "sub" ? "url(#arrow-sub)" : d.used ? "url(#arrow-used)" : "url(#arrow)"));
    const label = schemaRoot.append("g").selectAll("text").data(links.filter((l) => l.kind === "rel")).join("text")
      .attr("class", (d) => "s-label" + (d.used ? " used" : ""))
      .attr("text-anchor", "middle")
      .text((d) => d.prop.label + (d.used ? ` (${d3.format(".2s")(d.prop.count)})` : ""));
    const node = schemaRoot.append("g").selectAll("g").data(nodes).join("g")
      .attr("class", (d) => "s-node" + (d.count ? " used" : "") + (d.external ? " external" : ""));
    node.append("rect").attr("x", (d) => -d.w / 2).attr("y", (d) => -d.h / 2).attr("width", (d) => d.w).attr("height", (d) => d.h);
    node.append("text").attr("text-anchor", "middle").attr("y", (d) => (d.count ? -3 : 4)).text((d) => d.label);
    node.filter((d) => d.count).append("text").attr("class", "count").attr("text-anchor", "middle").attr("y", 11)
      .text((d) => d.count.toLocaleString());
    node.on("click", (e, d) => { if (!e.defaultPrevented) navigate({ kind: "class", id: d.id }, "schema"); })
      .on("mousemove", (e, d) => {
        const [x, y] = d3.pointer(e, $("stage"));
        const c = classById.get(d.id);
        showTooltip(`<strong>${esc(d.label)}</strong><div class="t-sub">${esc(qname(d.id))}</div>${c && c.comment ? `<div>${esc(c.comment.slice(0, 220))}${c.comment.length > 220 ? "…" : ""}</div>` : ""}`, x, y);
      })
      .on("mouseleave", hideTooltip)
      .call(d3.drag()
        .on("start", (e, d) => { if (!e.active) schemaSim.alphaTarget(0.2).restart(); d.fx = d.x; d.fy = d.y; })
        .on("drag", (e, d) => { d.fx = e.x; d.fy = e.y; })
        .on("end", (e, d) => { if (!e.active) schemaSim.alphaTarget(0); }));

    // Point where the line from the centre of a box towards (tx,ty) leaves the box
    const edgePoint = (n, tx, ty) => {
      const dx = tx - n.x, dy = ty - n.y;
      if (!dx && !dy) return [n.x, n.y];
      const s = Math.min(Math.abs((n.w / 2 + 2) / (dx || 1e-9)), Math.abs((n.h / 2 + 2) / (dy || 1e-9)));
      return [n.x + dx * s, n.y + dy * s];
    };
    const geometry = (d) => {
      const s = d.source, t = d.target;
      if (s === t) { // self-loop
        const x = s.x + s.w / 2 - 10, y = s.y - s.h / 2;
        return { p: `M${x - 16},${y} C${x - 16},${y - 46} ${x + 34},${y - 46} ${x + 4},${y}`, mx: x + 9, my: y - 40 };
      }
      const off = (d.k % 2 ? 1 : -1) * Math.ceil(d.k / 2) * 26 + (d.kind === "sub" ? 0 : 0);
      const mx0 = (s.x + t.x) / 2, my0 = (s.y + t.y) / 2;
      const len = Math.hypot(t.x - s.x, t.y - s.y) || 1;
      const cx = mx0 - ((t.y - s.y) / len) * off, cy = my0 + ((t.x - s.x) / len) * off;
      const [x1, y1] = edgePoint(s, cx, cy);
      const [x2, y2] = edgePoint(t, cx, cy);
      return { p: `M${x1},${y1} Q${cx},${cy} ${x2},${y2}`, mx: (x1 + 2 * cx + x2) / 4, my: (y1 + 2 * cy + y2) / 4 };
    };

    const degree = new Map();
    for (const l of links) for (const e of [l.source, l.target]) degree.set(e, (degree.get(e) || 0) + 1);
    const draw = () => {
      path.each(function (d) { d.g = geometry(d); d3.select(this).attr("d", d.g.p); });
      label.attr("x", (d) => d.g.mx).attr("y", (d) => d.g.my - 3);
      node.attr("transform", (d) => `translate(${d.x},${d.y})`);
    };
    schemaSim = d3.forceSimulation(nodes)
      .force("link", d3.forceLink(links).id((d) => d.id).distance((d) => (d.kind === "sub" ? 150 : 210)).strength((d) => (d.kind === "sub" ? 0.12 : 0.45)))
      .force("charge", d3.forceManyBody().strength(-1100).distanceMax(700))
      .force("collide", d3.forceCollide((d) => d.w / 2 + 18))
      // Classes with no relations would drift away; keep them close to the rest.
      .force("x", d3.forceX(0).strength((d) => (degree.get(d.id) ? 0.05 : 0.35)))
      .force("y", d3.forceY(0).strength((d) => (degree.get(d.id) ? 0.07 : 0.35)))
      .stop();
    for (let k = 0; k < 400; k++) schemaSim.tick(); // settle before drawing, then fit to view
    schemaSim.on("tick", draw);
    draw();
    const [x0, x1] = d3.extent(nodes, (d) => d.x), [y0, y1] = d3.extent(nodes, (d) => d.y);
    const k = Math.min(1.2, (width - 60) / (x1 - x0 + 200), (height - 60) / (y1 - y0 + 80));
    schemaSvg.call(schemaZoom.transform, d3.zoomIdentity.scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2));
    node.on("mouseenter.labels", (e, d) => label.classed("show", (l) => l.source.id === d.id || l.target.id === d.id))
      .on("mouseleave.labels", () => label.classed("show", false));
    highlightSchema();
  }

  function highlightSchema() {
    const id = state.sel && state.sel.kind === "class" ? state.sel.id : null;
    schemaRoot.selectAll(".s-node").classed("selected", (d) => d.id === id)
      .classed("dim", (d) => id && d.id !== id && !schemaRoot.selectAll(".s-link").data().some((l) =>
        (l.source.id === id && l.target.id === d.id) || (l.target.id === id && l.source.id === d.id)));
    schemaRoot.selectAll(".s-link").classed("dim", (l) => id && l.source.id !== id && l.target.id !== id);
    schemaRoot.selectAll(".s-label")
      .classed("dim", (l) => id && l.source.id !== id && l.target.id !== id)
      .classed("focus", (l) => id && (l.source.id === id || l.target.id === id));
  }

  function renderClassPanel(id) {
    const c = classById.get(id);
    const label = classLabel(id);
    const out = objProps.filter((p) => p.domain.includes(id));
    const inc = objProps.filter((p) => p.range.includes(id));
    const dataProps = schema.properties.filter((p) => p.kind === "data" && p.domain.includes(id));
    const subs = schema.classes.filter((x) => x.sub.includes(id));
    const rows = (list, side) => list.map((p) => `<tr><td><strong>${esc(p.label)}</strong><br><span class="muted">${
      (side === "out" ? p.range : p.domain).map((u) => `<button type="button" class="link" data-class="${esc(u)}">${esc(classLabel(u))}</button>`).join(", ") || "—"
    }</span></td><td>${p.count ? p.count.toLocaleString() : ""}</td></tr>`).join("");
    panel.innerHTML = `
      <div class="kicker">Class in the ESCO data model</div>
      <h2>${esc(label)}</h2>
      <p class="muted" style="font-size:12px">${esc(qname(id))}</p>
      ${c && c.comment ? `<p class="desc">${esc(c.comment)}</p>` : c ? "" : '<p class="muted">Defined outside the ESCO model (an imported vocabulary).</p>'}
      ${c ? `<p><strong>${c.count.toLocaleString()}</strong> instance${c.count === 1 ? "" : "s"} in ESCO ${esc(data.meta.version)}.</p>` : ""}
      ${c && c.sub.length ? `<h3>Is a</h3><p>${c.sub.map((u) => `<button type="button" class="link" data-class="${esc(u)}">${esc(classLabel(u))}</button>`).join(", ")}</p>` : ""}
      ${subs.length ? `<h3>Subclasses</h3><p>${subs.map((x) => `<button type="button" class="link" data-class="${esc(x.id)}">${esc(x.label)}</button>`).join(", ")}</p>` : ""}
      ${out.length ? `<h3>Relations from this class</h3><table class="props">${rows(out, "out")}</table>` : ""}
      ${inc.length ? `<h3>Relations to this class</h3><table class="props">${rows(inc, "in")}</table>` : ""}
      ${dataProps.length ? `<h3>Attributes</h3><table class="props">${dataProps.map((p) => `<tr><td>${esc(p.label)}<br><span class="muted">${esc(p.range.map(qname).join(", ") || "")}</span></td><td>${p.count ? p.count.toLocaleString() : ""}</td></tr>`).join("")}</table>` : ""}
      <p class="muted" style="font-size:12px">Numbers on the right are how often each relation is used in the data.</p>`;
    if (state.view === "schema") highlightSchema();
  }

  // ===================================================================
  // Start
  // ===================================================================
  const start = readHash();
  apply(start.sel, start.view);
  if (!start.sel) searchInput.focus();
})();
