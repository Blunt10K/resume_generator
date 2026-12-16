#!/usr/bin/env node
"use strict";
/*
 * Builds the compact data files used by the ESCO career explorer (public/esco/) from the
 * ESCO RDF dump. The dump is ~1 GB of RDF/XML, so it is streamed line by line; only English
 * labels and the parts the explorer needs are kept.
 *
 *   node scripts/build-esco.js [data/esco-v1.2.1.rdf] [data/model.rdf]
 *
 * Outputs:
 *   public/esco/esco-data.json     occupations, skills, ISCO groups (loaded by the explorer)
 *   public/esco/esco-skills.json   skill descriptions + ids (loaded on demand)
 *   public/esco/esco-schema.json   the ontology (classes + relations) with usage counts
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const ROOT = path.join(__dirname, "..");
const DATA_FILE = process.argv[2] || path.join(ROOT, "data", "esco-v1.2.1.rdf");
const MODEL_FILE = process.argv[3] || path.join(ROOT, "data", "model.rdf");
const OUT_DIR = path.join(ROOT, "public", "esco");

const ESCO = "http://data.europa.eu/esco/";
const MODEL = ESCO + "model#";

function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const tail = (uri) => uri.slice(uri.lastIndexOf("/") + 1);

// ---------------------------------------------------------------------------
// 1. Stream the data file
// ---------------------------------------------------------------------------
async function readData() {
  const ns = {};                  // prefix -> namespace (from the root element)
  const enLabels = new Map();     // label uri -> English text
  const allLabels = new Map();    // label uri -> [language, text] for every language
  const enDescs = new Map();      // node-literal uri -> English text
  const occupations = [];
  const skills = [];
  const isco = [];
  const typeCounts = new Map();   // class uri -> instance count
  const propCounts = new Map();   // property uri -> usage count

  let subj = null;
  let props = [];                 // [predicate, resource|null, text|null, lang|null]
  let pending = null;             // multi-line literal being read: { pred, lang, parts }

  const expand = (qname) => {
    const i = qname.indexOf(":");
    return i > 0 && ns[qname.slice(0, i)] ? ns[qname.slice(0, i)] + qname.slice(i + 1) : qname;
  };

  function finish() {
    const types = [];
    const get = (p) => props.filter((x) => x[0] === p);
    for (const [p, res] of props) {
      propCounts.set(p, (propCounts.get(p) || 0) + 1);
      if (p === "rdf:type") types.push(res);
    }
    for (const t of types) typeCounts.set(t, (typeCounts.get(t) || 0) + 1);

    if (types.includes("http://www.w3.org/2008/05/skos-xl#Label")) {
      for (const lf of get("skosXl:literalForm")) {
        if (!lf[3]) continue;
        allLabels.set(subj, [lf[3], lf[2]]);
        if (lf[3] === "en") enLabels.set(subj, lf[2]);
      }
    } else if (types.includes(MODEL + "NodeLiteral")) {
      const lang = get("esco:language")[0];
      const lit = get("esco:nodeLiteral")[0];
      if (lang && lit && lang[2] === "en") enDescs.set(subj, lit[2]);
    } else if (types.includes(MODEL + "Occupation")) {
      occupations.push({
        uri: subj,
        status: (get("iso-thes:status")[0] || [])[2],
        pref: get("skosXl:prefLabel").map((x) => x[1]),
        alt: get("skosXl:altLabel").map((x) => x[1]),
        hidden: get("skosXl:hiddenLabel").map((x) => x[1]),
        replacedBy: get("dct:isReplacedBy").map((x) => x[1]),
        desc: get("dct:description").map((x) => x[1]),
        code: (get("skos:notation")[0] || [])[2] || "",
        broader: get("skos:broader").map((x) => x[1]),
        ess: get("esco:relatedEssentialSkill").map((x) => x[1]),
        opt: get("esco:relatedOptionalSkill").map((x) => x[1]),
      });
    } else if (types.includes(MODEL + "Skill")) {
      skills.push({
        uri: subj,
        status: (get("iso-thes:status")[0] || [])[2],
        pref: get("skosXl:prefLabel").map((x) => x[1]),
        alt: get("skosXl:altLabel").map((x) => x[1]),
        hidden: get("skosXl:hiddenLabel").map((x) => x[1]),
        replacedBy: get("dct:isReplacedBy").map((x) => x[1]),
        desc: get("dct:description").map((x) => x[1]),
        type: tail((get("esco:skillType")[0] || [, ""])[1]),
        reuse: tail((get("esco:skillReuseLevel")[0] || [, ""])[1]),
      });
    } else if (subj.startsWith(ESCO + "isco/C")) {
      isco.push({
        uri: subj,
        code: (get("skos:notation")[0] || [])[2] || subj.slice((ESCO + "isco/C").length),
        pref: get("skosXl:prefLabel").map((x) => x[1]),
        broader: get("skos:broader").map((x) => x[1]),
      });
    }
  }

  const rl = readline.createInterface({ input: fs.createReadStream(DATA_FILE, { encoding: "utf8" }), crlfDelay: Infinity });
  let lines = 0;
  const started = Date.now();

  for await (const raw of rl) {
    lines++;
    if (lines % 5e6 === 0) process.stderr.write(`  ${(lines / 1e6).toFixed(0)}M lines, ${((Date.now() - started) / 1000).toFixed(0)}s\n`);

    if (pending) {
      const end = raw.indexOf(`</${pending.pred}>`);
      if (end === -1) { pending.parts.push(raw); continue; }
      pending.parts.push(raw.slice(0, end));
      props.push([pending.pred, null, decodeXml(pending.parts.join("\n")), pending.lang]);
      pending = null;
      continue;
    }

    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("<rdf:RDF") || line.startsWith("xmlns:")) {
      for (const m of line.matchAll(/xmlns:([\w-]+)="([^"]+)"/g)) ns[m[1]] = m[2];
      continue;
    }
    if (line.startsWith("<rdf:Description ")) {
      const m = line.match(/rdf:about="([^"]+)"/);
      subj = m ? decodeXml(m[1]) : null;
      props = [];
      continue;
    }
    if (line === "</rdf:Description>") {
      if (subj) finish();
      subj = null;
      continue;
    }
    if (!subj || line[0] !== "<") continue;

    // <pred rdf:resource="..."/>
    let m = line.match(/^<([\w-]+:[\w-]+)\s+rdf:resource="([^"]*)"\s*\/>$/);
    if (m) { props.push([m[1], decodeXml(m[2]), null, null]); continue; }

    // <pred attrs>text</pred>  or the start of a multi-line literal
    m = line.match(/^<([\w-]+:[\w-]+)((?:\s+[\w:-]+="[^"]*")*)\s*>(.*)$/s);
    if (m) {
      const [, pred, attrs, rest] = m;
      const lang = (attrs.match(/xml:lang="([^"]+)"/) || [])[1] || null;
      const close = `</${pred}>`;
      const end = rest.lastIndexOf(close);
      if (end !== -1) props.push([pred, null, decodeXml(rest.slice(0, end)), lang]);
      else pending = { pred, lang, parts: [rest] };
    }
  }

  // Expand prefixed predicate names now that all namespaces are known.
  const propCountsFull = new Map();
  for (const [k, v] of propCounts) propCountsFull.set(expand(k), v);
  process.stderr.write(`  read ${lines.toLocaleString()} lines in ${((Date.now() - started) / 1000).toFixed(0)}s\n`);
  return { enLabels, allLabels, enDescs, occupations, skills, isco, typeCounts, propCounts: propCountsFull };
}

// ---------------------------------------------------------------------------
// 2. Read the ontology (model.rdf) (small, pretty-printed by Protégé)
// ---------------------------------------------------------------------------
function readModel(typeCounts, propCounts) {
  const xml = fs.readFileSync(MODEL_FILE, "utf8");
  const label = (block) => decodeXml(((block.match(/<rdfs:label xml:lang="en">([\s\S]*?)<\/rdfs:label>/) ||
    block.match(/<rdfs:label>([\s\S]*?)<\/rdfs:label>/) || [])[1]) || "").trim();
  const comment = (block) => decodeXml(((block.match(/<rdfs:comment xml:lang="en">([\s\S]*?)<\/rdfs:comment>/) ||
    block.match(/<(?:skos:definition|rdfs:comment)[^>]*>([\s\S]*?)<\/(?:skos:definition|rdfs:comment)>/) || [])[1]) || "").trim();

  // Domain / range: either rdf:resource="X" or a nested owl:unionOf list of rdf:about="X".
  const refs = (block, tag) => {
    const out = [];
    for (const m of block.matchAll(new RegExp(`<${tag} rdf:resource="([^"]+)"\\s*/>`, "g"))) out.push(m[1]);
    for (const m of block.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))) {
      for (const r of m[1].matchAll(/rdf:(?:about|resource)="([^"]+)"/g)) out.push(r[1]);
    }
    return [...new Set(out)];
  };
  const blocks = (tag) => [...xml.matchAll(new RegExp(`<${tag} rdf:about="([^"]+)">([\\s\\S]*?)</${tag}>`, "g"))];

  const classes = blocks("owl:Class").map(([, id, b]) => ({
    id, label: label(b) || tail(id.replace("#", "/")), comment: comment(b),
    // Direct superclasses only (skip OWL restrictions nested inside rdfs:subClassOf).
    sub: [...b.matchAll(/<rdfs:subClassOf rdf:resource="([^"]+)"\s*\/>/g)].map((m) => m[1]),
    count: typeCounts.get(id) || 0,
  }));
  const properties = [
    ...blocks("owl:ObjectProperty").map((m) => ["object", m]),
    ...blocks("owl:DatatypeProperty").map((m) => ["data", m]),
  ].map(([kind, [, id, b]]) => ({
    id, kind, label: label(b) || tail(id.replace("#", "/")), comment: comment(b),
    domain: refs(b, "rdfs:domain"), range: refs(b, "rdfs:range"),
    inverse: refs(b, "owl:inverseOf")[0] || null, count: propCounts.get(id) || 0,
  }));
  return { classes, properties };
}

// ---------------------------------------------------------------------------
// 3. Occupation map: each occupation linked to its closest neighbours by skills,
//    laid out once here (force-directed) so the browser can draw 3,000 nodes instantly.
// ---------------------------------------------------------------------------
async function layoutMap(occRows, skillCount) {
  const { forceSimulation, forceLink, forceManyBody, forceX, forceY, forceCollide } = await import("d3-force");
  const Sim = require(path.join(ROOT, "public", "esco", "similarity.js"));
  const index = Sim.buildIndex(occRows, skillCount);
  const NEIGHBOURS = 4;
  const MIN_SIMILARITY = 0.12;

  const edgeMap = new Map();
  occRows.forEach((_, i) => {
    for (const [j, s] of Sim.topK(Sim.scoresFor(index, i), NEIGHBOURS)) {
      if (s < MIN_SIMILARITY) continue;
      const key = i < j ? `${i}:${j}` : `${j}:${i}`;
      if (!edgeMap.has(key)) edgeMap.set(key, [Math.min(i, j), Math.max(i, j), Math.round(s * 100)]);
    }
  });
  const edges = [...edgeMap.values()];

  // Anchor each ISCO major group (first digit) on a circle so the map has readable regions;
  // skill links then pull related occupations together across regions.
  const majors = [...new Set(occRows.map((o) => o.g[0] || "?"))].sort();
  const R = 1400;
  const anchor = Object.fromEntries(majors.map((m, k) => {
    const a = (k / majors.length) * 2 * Math.PI - Math.PI / 2;
    return [m, [Math.cos(a) * R, Math.sin(a) * R]];
  }));
  let seed = 42; // seeded so rebuilding gives the same map
  const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const nodes = occRows.map((o) => {
    const [ax, ay] = anchor[o.g[0] || "?"];
    return { x: ax + (rand() - 0.5) * 200, y: ay + (rand() - 0.5) * 200, m: o.g[0] || "?" };
  });
  const links = edges.map(([a, b, s]) => ({ source: a, target: b, s: s / 100 }));

  const sim = forceSimulation(nodes)
    .force("link", forceLink(links).distance((l) => 30 + (1 - l.s) * 60).strength((l) => 0.2 + l.s))
    .force("charge", forceManyBody().strength(-22).distanceMax(300))
    .force("x", forceX((d) => anchor[d.m][0]).strength(0.09))
    .force("y", forceY((d) => anchor[d.m][1]).strength(0.09))
    .force("collide", forceCollide(4))
    .randomSource(rand)
    .stop();
  for (let t = 0; t < 400; t++) sim.tick();

  return {
    xy: nodes.flatMap((n) => [Math.round(n.x), Math.round(n.y)]),
    edges,
    params: { neighbours: NEIGHBOURS, minSimilarity: MIN_SIMILARITY },
  };
}

// ---------------------------------------------------------------------------
// 4. Labels in every language. One gzipped file per language for the server (search across
//    languages, "all names" lookups) plus a small language list for the browser.
//    Each file: { occ: [[preferred, ...alternatives] | 0], skill: [...] }, aligned with esco-data.json.
// ---------------------------------------------------------------------------
const LANGUAGE_NAMES = {
  bg: ["Bulgarian", "български"], cs: ["Czech", "čeština"], da: ["Danish", "dansk"], de: ["German", "Deutsch"],
  el: ["Greek", "ελληνικά"], en: ["English", "English"], es: ["Spanish", "español"], et: ["Estonian", "eesti"],
  fi: ["Finnish", "suomi"], fr: ["French", "français"], ga: ["Irish", "Gaeilge"], hr: ["Croatian", "hrvatski"],
  hu: ["Hungarian", "magyar"], is: ["Icelandic", "íslenska"], it: ["Italian", "italiano"], lt: ["Lithuanian", "lietuvių"],
  lv: ["Latvian", "latviešu"], mt: ["Maltese", "Malti"], nl: ["Dutch", "Nederlands"], no: ["Norwegian", "norsk"],
  pl: ["Polish", "polski"], pt: ["Portuguese", "português"], ro: ["Romanian", "română"], sk: ["Slovak", "slovenčina"],
  sl: ["Slovenian", "slovenščina"], sv: ["Swedish", "svenska"], uk: ["Ukrainian", "українська"], ar: ["Arabic", "العربية"],
};

function writeLabels(allLabels, occs, skills, meta, allOccs, allSkills) {
  const zlib = require("zlib");
  const LABEL_DIR = path.join(ROOT, "server", "esco-labels");
  fs.rmSync(LABEL_DIR, { recursive: true, force: true });
  fs.mkdirSync(LABEL_DIR, { recursive: true });

  // Per language and per occupation/skill index:
  //   occ[i]  = [preferred, ...alternative]      (shown as names)
  //   occH[i] = [...hidden labels]               (search-only terms: abbreviations, misspellings, old titles)
  //   occF[i] = [...former names]                (names of obsolete concepts ESCO says this one replaces)
  //   withdrawn = [[kind, label, uri]]           (obsolete concepts with no replacement, so searches still explain them)
  const byLang = new Map();
  const slot = (lang) => {
    if (!byLang.has(lang)) {
      const blank = (n) => new Array(n).fill(0);
      byLang.set(lang, { occ: blank(occs.length), occH: blank(occs.length), occF: blank(occs.length),
        skill: blank(skills.length), skillH: blank(skills.length), skillF: blank(skills.length), withdrawn: [] });
    }
    return byLang.get(lang);
  };
  const group = (refs) => {
    const m = new Map();
    for (const r of refs || []) { const l = allLabels.get(r); if (l) (m.get(l[0]) || m.set(l[0], []).get(l[0])).push(l[1]); }
    return m;
  };
  const push = (arr, i, items) => { if (items.length) arr[i] = [...new Set([...(arr[i] || []), ...items])]; };

  const collect = (kind, list) => list.forEach((c, i) => {
    const prefs = new Map();
    for (const r of c.pref) { const l = allLabels.get(r); if (l && !prefs.has(l[0])) prefs.set(l[0], l[1]); }
    const alts = group(c.alt), hidden = group(c.hidden);
    for (const lang of new Set([...prefs.keys(), ...alts.keys()])) {
      const pref = prefs.get(lang) || "";
      const alt = [...new Set(alts.get(lang) || [])].filter((a) => a !== pref);
      if (pref || alt.length) slot(lang)[kind][i] = [pref, ...alt];
    }
    for (const [lang, h] of hidden) push(slot(lang)[kind + "H"], i, h);
  });
  collect("occ", occs);
  collect("skill", skills);

  // Obsolete concepts: their names point to the replacement, or are listed as withdrawn.
  const report = { replaced: 0, withdrawn: [] };
  const obsolete = (kind, all, list) => {
    const indexOf = new Map(list.map((c, i) => [c.uri, i]));
    for (const c of all) {
      if (c.status !== "obsolete") continue;
      const target = c.replacedBy.map((u) => indexOf.get(u)).find((x) => x != null);
      const names = group([...c.pref, ...c.alt, ...c.hidden]);
      if (target != null) report.replaced++;
      else report.withdrawn.push(`${kind} "${(names.get("en") || ["?"])[0]}"`);
      for (const [lang, n] of names) {
        if (target != null) push(slot(lang)[kind + "F"], target, n);
        else for (const label of new Set(n)) slot(lang).withdrawn.push([kind, label, c.uri]);
      }
    }
  };
  obsolete("occ", allOccs, occs);
  obsolete("skill", allSkills, skills);
  process.stderr.write(`  obsolete concepts: ${report.replaced} redirect to their replacement, ${report.withdrawn.length} withdrawn` +
    ` (occupations: ${report.withdrawn.filter((w) => w.startsWith("occ")).map((w) => w.slice(4)).join(", ")})\n`);

  const languages = [];
  let total = 0;
  for (const [lang, data] of [...byLang].sort((a, b) => a[0].localeCompare(b[0]))) {
    const count = (...arrs) => arrs.reduce((t, arr) => t + arr.reduce((n, x) => n + (x ? x.filter(Boolean).length : 0), 0), 0);
    const occLabels = count(data.occ, data.occH, data.occF), skillLabels = count(data.skill, data.skillH, data.skillF);
    const gz = zlib.gzipSync(JSON.stringify({ lang, ...data }), { level: 9 });
    fs.writeFileSync(path.join(LABEL_DIR, `${lang}.json.gz`), gz);
    total += gz.length;
    const [name, native] = LANGUAGE_NAMES[lang] || [lang, lang];
    languages.push({ code: lang, name, native, occLabels, skillLabels });
  }
  languages.sort((a, b) => (a.code === "en" ? -1 : b.code === "en" ? 1 : a.name.localeCompare(b.name)));
  fs.writeFileSync(path.join(OUT_DIR, "languages.json"), JSON.stringify({ meta, languages }));
  process.stderr.write(`  wrote server/esco-labels/*.json.gz (${languages.length} languages, ${(total / 1e6).toFixed(1)} MB) and public/esco/languages.json\n`);
}

// ---------------------------------------------------------------------------
// 5. Assemble compact outputs
// ---------------------------------------------------------------------------
async function main() {
  if (!fs.existsSync(DATA_FILE)) throw new Error(`Data file not found: ${DATA_FILE}`);
  process.stderr.write(`Reading ${DATA_FILE} …\n`);
  const d = await readData();
  const en = (refs) => refs.map((r) => d.enLabels.get(r)).find(Boolean) || "";
  const enAll = (refs) => [...new Set(refs.map((r) => d.enLabels.get(r)).filter(Boolean))];
  const enDesc = (refs) => refs.map((r) => d.enDescs.get(r)).find(Boolean) || "";

  // Skills
  const skills = d.skills.filter((s) => s.status !== "obsolete" && en(s.pref));
  const skillIndex = new Map(skills.map((s, i) => [s.uri, i]));
  const TYPE = { "skill": 0, "knowledge": 1, "": 2 }; // 2 = unspecified
  const REUSE = { "transversal": 0, "cross-sector": 1, "sector-specific": 2, "occupation-specific": 3, "": 4 };

  // ISCO groups (1-4 digit codes)
  const iscoByUri = new Map(d.isco.map((g) => [g.uri, g]));
  const iscoRows = d.isco
    .map((g) => [g.code, en(g.pref), g.broader[0] ? (iscoByUri.get(g.broader[0]) || {}).code || "" : ""])
    .sort((a, b) => a[0].localeCompare(b[0]));

  // Occupations
  const occs = d.occupations.filter((o) => o.status !== "obsolete" && en(o.pref));
  const occIndex = new Map(occs.map((o, i) => [o.uri, i]));
  const occRows = occs.map((o) => {
    const parentOcc = o.broader.find((b) => occIndex.has(b));
    const parentIsco = o.broader.find((b) => iscoByUri.has(b));
    // ISCO unit group: from a direct ISCO parent, or the leading 4 digits of the ESCO code
    const group = parentIsco ? iscoByUri.get(parentIsco).code : (o.code.match(/^\d{4}/) || [""])[0];
    const label = en(o.pref);
    return {
      id: tail(o.uri),
      l: label,
      a: enAll(o.alt).filter((x) => x !== label),
      d: enDesc(o.desc),
      c: o.code,
      g: group,
      p: parentOcc != null ? occIndex.get(parentOcc) : -1,
      e: [...new Set(o.ess.map((u) => skillIndex.get(u)).filter((x) => x != null))],
      o: [...new Set(o.opt.map((u) => skillIndex.get(u)).filter((x) => x != null))],
    };
  });

  const generated = new Date().toISOString();
  const meta = {
    source: path.basename(DATA_FILE),
    version: (path.basename(DATA_FILE).match(/v\d+(\.\d+)*/) || ["unknown"])[0],
    generated,
    counts: { occupations: occRows.length, skills: skills.length, iscoGroups: iscoRows.length },
    attribution: "ESCO classification, © European Union, licensed under CC BY 4.0 (https://esco.ec.europa.eu)",
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const write = (name, obj) => {
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, JSON.stringify(obj));
    process.stderr.write(`  wrote ${path.relative(ROOT, file)} (${(fs.statSync(file).size / 1e6).toFixed(2)} MB)\n`);
  };

  process.stderr.write("Laying out the occupation map …\n");
  const map = await layoutMap(occRows, skills.length);

  write("esco-data.json", {
    meta,
    isco: iscoRows,
    skills: skills.map((s) => [en(s.pref), TYPE[s.type] ?? 2, REUSE[s.reuse] ?? 4]),
    occupations: occRows,
    map,
  });
  write("esco-skills.json", { meta, skills: skills.map((s) => [tail(s.uri), enDesc(s.desc)]) });
  writeLabels(d.allLabels, occs, skills, meta, d.occupations, d.skills);
  write("esco-schema.json", { meta, ...readModel(d.typeCounts, d.propCounts) });

  const linked = occRows.reduce((n, o) => n + o.e.length + o.o.length, 0);
  process.stderr.write(`Done: ${occRows.length} occupations, ${skills.length} skills, ${linked} occupation–skill links, ${iscoRows.length} ISCO groups.\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
