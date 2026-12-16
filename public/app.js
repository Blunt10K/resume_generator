(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const clone = (o) => JSON.parse(JSON.stringify(o));

  // Stable stringify (sorted keys) so equal documents compare equal.
  function stable(v) {
    if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
    if (v && typeof v === "object") {
      return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
    }
    return JSON.stringify(v);
  }

  // ---------- Defaults ----------
  const DEFAULT_DESIGN = { template: "modern", accent: "#0f5e73", font: "helvetica", fontSize: 9.5, lang: "en" };
  // Fixed wording printed on the CV (section headings and labels). The CV's own content is never translated.
  const HEADINGS = {
    en: {
      experience: "Experience", experienceProjects: "Experience &amp; Projects", experienceSlash: "Experience/Projects",
      education: "Education", academic: "Academic Background", certifications: "Certifications",
      skills: "Skills", skillsTools: "Skills &amp; Tools", skillsAndTools: "Skills and Tools",
      languages: "Languages", languageProficiency: "Language Proficiency",
      personal: "Personal Details", location: "Location:", links: "Links", phone: "Telephone:", email: "Email:",
      page: "Page", of: "of",
    },
    fr: {
      experience: "Expérience professionnelle", experienceProjects: "Expériences et projets", experienceSlash: "Expériences/Projets",
      education: "Formation", academic: "Formation", certifications: "Certifications",
      skills: "Compétences", skillsTools: "Compétences et outils", skillsAndTools: "Compétences et outils",
      languages: "Langues", languageProficiency: "Compétences linguistiques",
      personal: "Informations personnelles", location: "Adresse\u00a0:", links: "Liens", phone: "Téléphone\u00a0:", email: "E-mail\u00a0:",
      page: "Page", of: "sur",
    },
  };
  let H = HEADINGS.en; // set for each render from the design being shown
  const FONTS = {
    helvetica: { label: "Helvetica (clean sans)", css: '"Helvetica Neue", Helvetica, "Segoe UI", Arial, sans-serif' },
    calibri: { label: "Calibri (classic Office)", css: 'Calibri, Carlito, "Segoe UI", "Helvetica Neue", Arial, sans-serif' },
    georgia: { label: "Georgia (readable serif)", css: 'Georgia, "Times New Roman", serif' },
    garamond: { label: "Garamond (elegant serif)", css: '"EB Garamond", Garamond, "Apple Garamond", "Iowan Old Style", Georgia, serif' }
  };
  const TEMPLATES = {
    modern: { label: "Modern", desc: "Name header with contacts, two clean columns" },
    classic: { label: "Classic", desc: "Your original layout: grey title banner, italic headings" },
    minimal: { label: "Minimal", desc: "Single column, quiet headings, lots of white space" }
  };
  const ACCENTS = ["#0f5e73", "#1d4ed8", "#7c3aed", "#047857", "#8b1a1a", "#b45309", "#374151"];

  const STARTER = {
    name: "Your Name", title: "Your Professional Title", location: "City, Country", phone: "", email: "",
    links: [{ label: "LinkedIn", url: "" }],
    education: [{ degree: "Degree", institution: "University", location: "", dates: "" }],
    certifications: [],
    skills: ["Category: skill, skill"],
    languages: [{ language: "English", level: "" }],
    experience: [{ title: "Role / project", org: "Organisation", dates: "2024 — Present", description: "", bullets: ["What you achieved"] }]
  };

  function normaliseContent(data) {
    const out = Object.assign({ name: "", title: "", location: "", phone: "", email: "",
      links: [], education: [], certifications: [], skills: [], languages: [], experience: [] }, data || {});
    for (const k of ["links", "education", "certifications", "skills", "languages", "experience"]) {
      if (!Array.isArray(out[k])) out[k] = [];
    }
    out.experience.forEach((e) => { if (!Array.isArray(e.bullets)) e.bullets = []; });
    out.links.forEach((l) => delete l.heading); // from the old layout
    return out;
  }
  const normaliseDesign = (d) => Object.assign({}, DEFAULT_DESIGN, d || {});

  // ---------- API ----------
  async function api(method, url, body) {
    const res = await fetch("/api" + url, {
      method,
      headers: { "Content-Type": "application/json", "X-CV-Editor": "1" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin"
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !url.startsWith("/auth/")) {
      showAuth();
      throw new Error(data.error || "Please log in.");
    }
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
    return data;
  }

  // ---------- State ----------
  const state = {
    user: null,
    cvs: [],
    cvId: null,
    base: null,        // latest saved version { versionNo, content, design, createdAt }
    content: null,     // what's in the editor now
    design: null,
    viewing: null,     // a past version being previewed (read-only)
    restoredFrom: null,
    tab: "content"
  };

  const draftKey = () => `cv-editor:draft:${state.user.id}:${state.cvId}`;
  const lastCvKey = () => `cv-editor:last-cv:${state.user.id}`;
  const isDirty = () => !!state.base &&
    (stable(state.content) !== stable(state.base.content) || stable(state.design) !== stable(state.base.design));

  function pendingKinds() {
    if (!state.base) return [];
    const k = [];
    if (stable(state.content) !== stable(state.base.content)) k.push("content");
    if (state.design.template !== state.base.design.template) k.push("layout");
    if (["accent", "font", "fontSize", "lang"].some((x) => state.design[x] !== state.base.design[x])) k.push("format");
    return k;
  }

  // Local draft so nothing is lost between "Save version" clicks (refresh, switching CVs, etc.)
  let draftTimer;
  function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      if (!state.cvId) return;
      if (isDirty()) {
        localStorage.setItem(draftKey(), JSON.stringify({
          content: state.content, design: state.design, baseVersion: state.base.versionNo, restoredFrom: state.restoredFrom
        }));
      } else {
        localStorage.removeItem(draftKey());
      }
    }, 250);
  }

  function changed() {
    state.viewing = null;
    renderPreview();
    updateStatus();
    saveDraft();
  }

  function updateStatus() {
    const s = $("save-status");
    if (!state.base) { s.textContent = ""; return; }
    if (isDirty()) {
      s.className = "save-status dirty";
      s.textContent = `Unsaved changes (${pendingKinds().join(", ")}) · draft kept in this browser`;
    } else {
      s.className = "save-status";
      s.textContent = `Saved · version ${state.base.versionNo}`;
    }
    $("btn-save").disabled = !isDirty();
  }

  // ---------- Auth ----------
  let authMode = "login";
  function showAuth() {
    state.user = null;
    $("app").hidden = true;
    $("auth").hidden = false;
    $("auth-email").focus();
  }

  function setAuthMode(mode) {
    authMode = mode;
    document.querySelectorAll(".auth-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    document.querySelectorAll(".register-only").forEach((n) => (n.hidden = mode !== "register"));
    $("auth-submit").textContent = mode === "register" ? "Create account" : "Log in";
    $("auth-password").autocomplete = mode === "register" ? "new-password" : "current-password";
    $("auth-error").textContent = "";
  }
  document.querySelectorAll(".auth-tabs button").forEach((b) => b.addEventListener("click", () => setAuthMode(b.dataset.mode)));
  setAuthMode("login");

  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("auth-error").textContent = "";
    $("auth-submit").disabled = true;
    try {
      const { user } = await api("POST", `/auth/${authMode}`, {
        email: $("auth-email").value, password: $("auth-password").value, name: $("auth-name").value
      });
      $("auth-password").value = "";
      await startWorkspace(user);
    } catch (err) {
      $("auth-error").textContent = err.message;
    } finally {
      $("auth-submit").disabled = false;
    }
  });

  $("btn-logout").addEventListener("click", async () => {
    await api("POST", "/auth/logout").catch(() => {});
    location.reload();
  });

  // ---------- Workspace ----------
  async function startWorkspace(user) {
    state.user = user;
    $("auth").hidden = true;
    $("app").hidden = false;
    $("user-label").textContent = user.name || user.email;

    await refreshCvList();
    if (!state.cvs.length) {
      // First visit: bring over anything saved by the earlier browser-only version of the app.
      let content = STARTER;
      try {
        const legacy = JSON.parse(localStorage.getItem("cv-editor:data:v1") || "null");
        if (legacy) content = legacy;
      } catch (_) { /* ignore */ }
      await api("POST", "/cvs", { title: "My CV", content: normaliseContent(content), design: DEFAULT_DESIGN });
      await refreshCvList();
    }
    const last = Number(localStorage.getItem(lastCvKey()));
    await openCv(state.cvs.some((c) => c.id === last) ? last : state.cvs[0].id);
  }

  async function refreshCvList() {
    const { cvs } = await api("GET", "/cvs");
    state.cvs = cvs;
    const sel = $("cv-select");
    sel.replaceChildren(...cvs.map((c) => {
      const o = document.createElement("option");
      o.value = c.id;
      o.textContent = `${c.title} (v${c.latestVersion})`;
      return o;
    }));
    if (state.cvId) sel.value = state.cvId;
  }

  async function openCv(id) {
    const { cv, version } = await api("GET", `/cvs/${id}`);
    state.cvId = cv.id;
    state.base = { versionNo: version.versionNo, content: normaliseContent(version.content), design: normaliseDesign(version.design), createdAt: version.createdAt };
    state.content = clone(state.base.content);
    state.design = clone(state.base.design);
    state.viewing = null;
    state.restoredFrom = null;
    localStorage.setItem(lastCvKey(), cv.id);
    $("cv-select").value = cv.id;

    try {
      const draft = JSON.parse(localStorage.getItem(draftKey()) || "null");
      if (draft) {
        state.content = normaliseContent(draft.content);
        state.design = normaliseDesign(draft.design);
        state.restoredFrom = draft.restoredFrom || null;
      }
    } catch (_) { localStorage.removeItem(draftKey()); }

    renderAll();
  }

  function renderAll() {
    renderEditor();
    renderDesign();
    if (state.tab === "history") renderHistory();
    renderPreview();
    updateStatus();
  }

  $("cv-select").addEventListener("change", (e) => openCv(Number(e.target.value)).catch((err) => alert(err.message)));

  // ----- New / rename / delete CV -----
  $("btn-new-cv").addEventListener("click", () => {
    $("new-title").value = "";
    $("new-dialog").showModal();
  });
  $("new-dialog").addEventListener("close", async () => {
    if ($("new-dialog").returnValue !== "ok") return;
    const from = document.querySelector('input[name="new-from"]:checked').value;
    try {
      const { cv } = await api("POST", "/cvs", {
        title: $("new-title").value,
        content: from === "copy" ? state.content : STARTER,
        design: from === "copy" ? state.design : DEFAULT_DESIGN,
        note: from === "copy" ? `Copied from "${currentCv().title}"` : "Created"
      });
      await refreshCvList();
      await openCv(cv.id);
    } catch (err) { alert(err.message); }
  });

  const currentCv = () => state.cvs.find((c) => c.id === state.cvId) || { title: "" };

  $("btn-rename-cv").addEventListener("click", async () => {
    const title = prompt("New name for this CV:", currentCv().title);
    if (!title || !title.trim()) return;
    try {
      await api("PATCH", `/cvs/${state.cvId}`, { title });
      await refreshCvList();
    } catch (err) { alert(err.message); }
  });

  $("btn-delete-cv").addEventListener("click", async () => {
    const cv = currentCv();
    if (!confirm(`Delete "${cv.title}" and all of its ${cv.latestVersion} saved version(s)? This can't be undone.`)) return;
    try {
      await api("DELETE", `/cvs/${state.cvId}`);
      localStorage.removeItem(draftKey());
      state.cvId = null;
      await refreshCvList();
      if (state.cvs.length) await openCv(state.cvs[0].id);
      else await startWorkspace(state.user);
    } catch (err) { alert(err.message); }
  });

  // ----- Save version -----
  $("btn-save").addEventListener("click", () => {
    if (!isDirty()) return;
    $("save-changes").textContent = "Changes since version " + state.base.versionNo + ": " + pendingKinds().join(", ");
    $("save-note").value = state.restoredFrom ? `Restored from version ${state.restoredFrom}` : "";
    $("save-dialog").showModal();
  });
  $("save-dialog").addEventListener("close", async () => {
    if ($("save-dialog").returnValue !== "ok") return;
    try {
      const { version } = await api("POST", `/cvs/${state.cvId}/versions`, {
        content: state.content, design: state.design, note: $("save-note").value
      });
      state.base = { versionNo: version.versionNo, content: normaliseContent(version.content), design: normaliseDesign(version.design), createdAt: version.createdAt };
      state.restoredFrom = null;
      localStorage.removeItem(draftKey());
      await refreshCvList();
      updateStatus();
      if (state.tab === "history") renderHistory();
    } catch (err) { alert("Could not save: " + err.message); }
  });

  // Ctrl/Cmd+S saves a version.
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && !$("app").hidden) {
      e.preventDefault();
      $("btn-save").click();
    }
  });

  // ---------- Tabs ----------
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => {
    state.tab = b.dataset.tab;
    document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
    for (const t of ["content", "design", "history"]) $("panel-" + t).hidden = t !== state.tab;
    if (state.tab === "history") renderHistory();
  }));

  // ---------- DOM helper ----------
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "className") node.className = v;
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat(Infinity)) if (c != null && c !== false) node.append(c);
    return node;
  }

  // ---------- Content editor ----------
  const LISTS = {
    links: {
      title: "Links (LinkedIn, GitHub, …)",
      itemLabel: (i) => i.label || i.url || "New link",
      blank: { label: "", url: "" },
      fields: [{ key: "label", label: "Label (e.g. LinkedIn)" }, { key: "url", label: "URL" }]
    },
    education: {
      title: "Academic Background",
      itemLabel: (i) => i.degree || "New qualification",
      blank: { degree: "", institution: "", location: "", dates: "" },
      fields: [
        { key: "degree", label: "Degree / qualification" },
        { key: "institution", label: "Institution" },
        { key: "location", label: "Location" },
        { key: "dates", label: "Dates (e.g. Sep 2017 - Oct 2020)" }
      ]
    },
    certifications: {
      title: "Certifications",
      itemLabel: (i) => [i.date, i.name].filter(Boolean).join(": ") || "New certification",
      blank: { date: "", name: "" },
      fields: [{ key: "date", label: "Date (e.g. Jan 2022)" }, { key: "name", label: "Certification - issuer" }]
    },
    languages: {
      title: "Language Proficiency",
      itemLabel: (i) => i.language || "New language",
      blank: { language: "", level: "" },
      fields: [{ key: "language", label: "Language" }, { key: "level", label: "Level (optional)" }]
    },
    experience: {
      title: "Work Experience / Projects",
      itemLabel: (i) => i.title || "New role",
      blank: { title: "", org: "", dates: "", description: "", bullets: [] },
      addToTop: true,
      fields: [
        { key: "title", label: "Role / project title" },
        { key: "org", label: "Organisation" },
        { key: "dates", label: "Dates (e.g. Jan 2022 — Present)" },
        { key: "description", label: "Summary (optional)", type: "textarea" },
        { key: "bullets", label: "Bullet points — one per line", type: "lines" }
      ]
    }
  };

  const contentPanel = $("panel-content");
  const openSections = new Set(["profile"]);

  function section(id, title, body) {
    const d = el("details", { "data-id": id }, el("summary", {}, title), el("div", { className: "section-body" }, body));
    d.open = openSections.has(id);
    d.addEventListener("toggle", () => (d.open ? openSections.add(id) : openSections.delete(id)));
    return d;
  }

  let fieldSeq = 0;
  function field(obj, { key, label, type = "text" }, onInput) {
    const id = "f" + ++fieldSeq;
    let input;
    if (type === "lines") {
      input = el("textarea", { id, rows: Math.max(3, (obj[key] || []).length + 1) });
      input.value = (obj[key] || []).join("\n");
      input.addEventListener("input", () => {
        obj[key] = input.value.split("\n").map((s) => s.trim()).filter(Boolean);
        onInput && onInput();
        changed();
      });
    } else {
      input = type === "textarea" ? el("textarea", { id, rows: 3 }) : el("input", { id, type: "text" });
      input.value = obj[key] || "";
      input.addEventListener("input", () => {
        obj[key] = input.value;
        onInput && onInput();
        changed();
      });
    }
    return [el("label", { for: id }, label), input];
  }

  function listEditor(listKey) {
    const spec = LISTS[listKey];
    const arr = state.content[listKey];
    const wrap = el("div");
    if (spec.addToTop) {
      wrap.append(el("p", { className: "hint" }, "Newest first. Tip: write [link text](https://…) to add a link; plain URLs are linked automatically."));
    }
    arr.forEach((item, idx) => {
      const titleEl = el("span", { className: "item-title" }, spec.itemLabel(item));
      const move = (delta) => {
        const j = idx + delta;
        if (j < 0 || j >= arr.length) return;
        [arr[idx], arr[j]] = [arr[j], arr[idx]];
        changed();
        renderEditor();
      };
      wrap.append(el("div", { className: "item" },
        el("div", { className: "item-head" },
          titleEl,
          el("button", { type: "button", className: "icon", title: "Move up", onclick: () => move(-1) }, "↑"),
          el("button", { type: "button", className: "icon", title: "Move down", onclick: () => move(1) }, "↓"),
          el("button", { type: "button", className: "icon danger", title: "Remove", onclick: () => {
            if (!confirm(`Remove "${spec.itemLabel(item)}"?`)) return;
            arr.splice(idx, 1);
            changed();
            renderEditor();
          } }, "✕")),
        spec.fields.map((f) => field(item, f, () => (titleEl.textContent = spec.itemLabel(item))))));
    });
    wrap.append(el("button", { type: "button", className: "small", onclick: () => {
      spec.addToTop ? arr.unshift(clone(spec.blank)) : arr.push(clone(spec.blank));
      openSections.add(listKey);
      changed();
      renderEditor();
      const items = contentPanel.querySelectorAll(`details[data-id="${listKey}"] .item`);
      const target = spec.addToTop ? items[0] : items[items.length - 1];
      target && target.querySelector("input, textarea").focus();
    } }, spec.addToTop ? "+ Add (at top)" : "+ Add"));
    return wrap;
  }

  function renderEditor() {
    const scroll = contentPanel.scrollTop;
    const c = state.content;
    contentPanel.replaceChildren(
      section("profile", "Name & Professional Title", [
        field(c, { key: "name", label: "Full name" }),
        field(c, { key: "title", label: "Professional title" }),
        field(c, { key: "location", label: "Location" }),
        field(c, { key: "phone", label: "Telephone" }),
        field(c, { key: "email", label: "Email" })
      ]),
      section("links", LISTS.links.title, listEditor("links")),
      section("education", LISTS.education.title, listEditor("education")),
      section("certifications", LISTS.certifications.title, listEditor("certifications")),
      section("skills", "Skills & Tools", [
        field(c, { key: "skills", label: "One skill per line (e.g. Programming: Python, R)", type: "lines" })
      ]),
      section("languages", LISTS.languages.title, listEditor("languages")),
      section("experience", LISTS.experience.title, listEditor("experience"))
    );
    contentPanel.scrollTop = scroll;
  }

  // ---------- Layout & format editor ----------
  function renderDesign() {
    const d = state.design;
    const set = (k, v) => { d[k] = v; changed(); renderDesign(); };

    const templateCards = Object.entries(TEMPLATES).map(([key, t]) =>
      el("label", { className: "choice" + (d.template === key ? " selected" : "") },
        el("input", { type: "radio", name: "template", value: key, checked: d.template === key, onchange: () => set("template", key) }),
        el("span", { className: "choice-title" }, t.label),
        el("span", { className: "choice-desc" }, t.desc)));

    const swatches = ACCENTS.map((c) => el("button", {
      type: "button", className: "swatch" + (d.accent === c ? " selected" : ""), style: `background:${c}`,
      title: c, "aria-label": `Accent colour ${c}`, onclick: () => set("accent", c)
    }));
    const custom = el("input", { type: "color", value: d.accent, title: "Custom colour", "aria-label": "Custom accent colour" });
    custom.addEventListener("input", () => { d.accent = custom.value; changed(); });
    custom.addEventListener("change", () => renderDesign());

    const fontSel = el("select", { id: "design-font", onchange: (e) => set("font", e.target.value) },
      Object.entries(FONTS).map(([k, f]) => el("option", { value: k, selected: d.font === k }, f.label)));

    const sizeOut = el("output", {}, `${d.fontSize} pt`);
    const size = el("input", { id: "design-size", type: "range", min: 8, max: 12, step: 0.5, value: d.fontSize });
    size.addEventListener("input", () => { d.fontSize = Number(size.value); sizeOut.textContent = `${d.fontSize} pt`; changed(); });

    $("panel-design").replaceChildren(
      el("div", { className: "design-group" },
        el("h3", {}, "Layout"),
        el("p", { className: "hint" }, "The overall arrangement of the page."),
        el("div", { className: "choices" }, templateCards)),
      el("div", { className: "design-group" },
        el("h3", {}, "Format"),
        el("label", {}, "Accent colour"),
        el("div", { className: "swatches" }, swatches, custom),
        el("label", { for: "design-font" }, "Font"),
        fontSel,
        el("label", { for: "design-size" }, "Base text size ", sizeOut),
        size,
        el("label", {}, "Section headings"),
        el("div", { className: "segmented", role: "group", "aria-label": "Section heading language" },
          [["en", "English"], ["fr", "Français"]].map(([code, label]) =>
            el("button", { type: "button", className: d.lang === code ? "on" : "", "aria-pressed": String(d.lang === code), onclick: () => set("lang", code) }, label))),
        el("p", { className: "hint" }, "Translates the headings and labels only. Your own text stays as you wrote it."),
        el("p", { className: "hint" }, "If the CV runs past 2 pages, text is shrunk automatically to fit.")),
      el("button", { type: "button", className: "small", onclick: () => { state.design = clone(DEFAULT_DESIGN); changed(); renderDesign(); } }, "Reset layout & format to defaults")
    );
  }

  // ---------- History ----------
  const fmtDate = (s) => new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  async function renderHistory() {
    const panel = $("panel-history");
    const cvId = state.cvId;
    panel.replaceChildren(el("p", { className: "hint" }, "Loading…"));
    let versions;
    try {
      ({ versions } = await api("GET", `/cvs/${cvId}/versions`));
    } catch (err) {
      panel.replaceChildren(el("p", { className: "auth-error" }, err.message));
      return;
    }
    if (cvId !== state.cvId) return;
    panel.replaceChildren(
      el("p", { className: "hint" }, "Every saved version is kept. Preview one to compare, or restore it into the editor and save it as a new version."),
      ...versions.map((v) => el("div", {
        className: "version" + (state.viewing && state.viewing.versionNo === v.versionNo ? " viewing" : "") +
          (v.versionNo === state.base.versionNo ? " latest" : "")
      },
        el("div", { className: "version-head" },
          el("strong", {}, `Version ${v.versionNo}`),
          v.versionNo === state.base.versionNo ? el("span", { className: "tag latest-tag" }, "latest") : null,
          el("span", { className: "version-date" }, fmtDate(v.createdAt))),
        el("div", { className: "version-tags" }, v.changes.map((k) => el("span", { className: "tag tag-" + k }, k))),
        v.note ? el("p", { className: "version-note" }, v.note) : null,
        el("div", { className: "version-actions" },
          el("button", { type: "button", className: "small", onclick: () => previewVersion(v.versionNo) }, "Preview"),
          v.versionNo !== state.base.versionNo || isDirty()
            ? el("button", { type: "button", className: "small", onclick: () => restoreVersion(v.versionNo) }, "Restore")
            : null)))
    );
  }

  async function fetchVersion(no) {
    const { version } = await api("GET", `/cvs/${state.cvId}/versions/${no}`);
    return { ...version, content: normaliseContent(version.content), design: normaliseDesign(version.design) };
  }

  async function previewVersion(no) {
    try {
      state.viewing = await fetchVersion(no);
      renderPreview();
      renderHistory();
    } catch (err) { alert(err.message); }
  }

  async function restoreVersion(no) {
    if (isDirty() && !confirm("Replace your unsaved changes with version " + no + "?")) return;
    try {
      const v = await fetchVersion(no);
      state.content = clone(v.content);
      state.design = clone(v.design);
      state.restoredFrom = no;
      changed();
      renderAll();
    } catch (err) { alert(err.message); }
  }

  function renderViewingBar() {
    const bar = $("viewing-bar");
    if (!state.viewing) { bar.hidden = true; return; }
    const v = state.viewing;
    bar.hidden = false;
    bar.replaceChildren(
      el("span", {}, el("strong", {}, `Previewing version ${v.versionNo}`), ` · saved ${fmtDate(v.createdAt)}`, v.note ? ` · “${v.note}”` : ""),
      el("span", { className: "viewing-actions" },
        el("button", { type: "button", className: "small", onclick: () => restoreVersion(v.versionNo) }, "Restore this version"),
        el("button", { type: "button", className: "small", onclick: () => { state.viewing = null; renderPreview(); renderHistory(); } }, "Back to my draft"))
    );
  }

  // ---------- Preview rendering ----------
  const cvEl = $("cv");

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function href(url) {
    const u = String(url).trim();
    return /^(https?:|mailto:)/i.test(u) ? u : "https://" + u;
  }
  // Escapes text, then turns [text](url) and bare http(s) URLs into links.
  function rich(text) {
    return esc(text).replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+)/g, (m, label, url, bare) => {
      if (label) return `<a href="${url}">${label}</a>`;
      const trail = bare.match(/[.,;:!?)]+$/);
      const clean = trail ? bare.slice(0, -trail[0].length) : bare;
      return `<a href="${clean}">${clean}</a>${trail ? trail[0] : ""}`;
    });
  }
  const has = (arr) => arr && arr.length > 0;
  const titleCase = (s) => String(s || "").toLowerCase().replace(/(^|[\s\-'’])(\p{L})/gu, (m, a, c) => a + c.toUpperCase());

  function renderModern(cv) {
    const contact = [];
    if (cv.location) contact.push(`<li>${esc(cv.location)}</li>`);
    if (cv.phone) contact.push(`<li>${esc(cv.phone)}</li>`);
    if (cv.email) contact.push(`<li><a href="mailto:${esc(cv.email)}">${esc(cv.email)}</a></li>`);
    for (const l of cv.links) {
      if (!l.url) continue;
      const shown = String(l.url).replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
      contact.push(`<li>${l.label ? `<span class="k">${esc(l.label)}</span> ` : ""}<a href="${esc(href(l.url))}">${esc(shown)}</a></li>`);
    }

    const side = [];
    const sec = (title, body) => `<section class="cv-sec"><h3>${title}</h3>${body}</section>`;
    if (has(cv.education)) {
      side.push(sec(H.education, cv.education.map((e) => `<div class="cv-edu">
        ${e.degree ? `<p class="strong">${esc(e.degree)}</p>` : ""}
        ${e.institution ? `<p>${esc(e.institution)}</p>` : ""}
        ${e.location || e.dates ? `<p class="muted">${[e.location, e.dates].filter(Boolean).map(esc).join(" · ")}</p>` : ""}
      </div>`).join("")));
    }
    if (has(cv.skills)) {
      side.push(sec(H.skillsTools, `<ul class="cv-skills">${cv.skills.map((s) => {
        const m = String(s).match(/^([^:]{1,40}):\s*(.+)$/);
        return m ? `<li><span class="cat">${esc(m[1])}</span>${rich(m[2])}</li>` : `<li>${rich(s)}</li>`;
      }).join("")}</ul>`));
    }
    if (has(cv.certifications)) {
      side.push(sec(H.certifications, `<ul class="cv-certs">${cv.certifications.map((c) =>
        `<li><span>${rich(c.name)}</span>${c.date ? `<span class="muted">${esc(c.date)}</span>` : ""}</li>`).join("")}</ul>`));
    }
    const langs = cv.languages.filter((l) => l.language);
    if (langs.length) {
      side.push(sec(H.languages, `<ul class="cv-langs">${langs.map((l) =>
        `<li><span>${esc(l.language)}</span>${l.level ? `<span class="muted">${esc(l.level)}</span>` : ""}</li>`).join("")}</ul>`));
    }

    const main = cv.experience.map((x) => `<article class="cv-entry">
        <div class="cv-entry-top"><h4>${esc(x.title)}</h4>${x.dates ? `<span class="dates">${esc(x.dates)}</span>` : ""}</div>
        ${x.org ? `<p class="org">${esc(x.org)}</p>` : ""}
        ${x.description ? `<p class="desc">${rich(x.description)}</p>` : ""}
        ${has(x.bullets) ? `<ul>${x.bullets.map((b) => `<li>${rich(b)}</li>`).join("")}</ul>` : ""}
      </article>`).join("");

    return `
      <header class="cv-head">
        <div>
          <h1 class="cv-name">${esc(titleCase(cv.name))}</h1>
          ${cv.title ? `<p class="cv-title">${esc(cv.title)}</p>` : ""}
        </div>
        ${contact.length ? `<ul class="cv-contact">${contact.join("")}</ul>` : ""}
      </header>
      <div class="cv-body">
        <aside class="cv-side">${side.join("")}</aside>
        <div class="cv-main">${has(cv.experience) ? `<section class="cv-sec"><h3>${H.experienceProjects}</h3>${main}</section>` : ""}</div>
      </div>`;
  }

  function renderClassic(cv) {
    const side = [];
    const sec = (title, body) => `<section class="cl-sec"><h3>${title}</h3>${body}</section>`;
    if (cv.location) side.push(sec(H.personal, `<p>${H.location} ${esc(cv.location)}</p>`));
    const links = cv.links.filter((l) => l.label || l.url);
    if (links.length) {
      side.push(sec(H.links, links.map((l) =>
        `<p>${l.label ? esc(l.label) + ": " : ""}${l.url ? `<a href="${esc(href(l.url))}">${esc(l.url)}</a>` : ""}</p>`).join("")));
    }
    if (has(cv.education)) {
      side.push(sec(H.academic, cv.education.map((e) =>
        ["degree", "institution", "location", "dates"].filter((k) => e[k]).map((k) => `<p>${esc(e[k])}</p>`).join("")
      ).join('<div class="cl-gap"></div>')));
    }
    if (has(cv.certifications)) {
      side.push(sec(H.certifications, cv.certifications.map((c) =>
        `<p>${c.date ? `<strong>${esc(c.date)}:</strong> ` : ""}${rich(c.name)}</p>`).join("")));
    }
    if (has(cv.skills)) side.push(sec(H.skillsAndTools, cv.skills.map((s) => `<p>${rich(s)}</p>`).join("")));
    const langs = cv.languages.filter((l) => l.language);
    if (langs.length) {
      side.push(sec(H.languageProficiency, langs.map((l) => `<p>${esc(l.language)}${l.level ? " - " + esc(l.level) : ""}</p>`).join("")));
    }

    const main = cv.experience.map((x) => {
      const head = [x.title ? `<span class="t">${esc(x.title)}</span>` : "", x.org ? esc(x.org) : "",
        x.dates ? `<span class="d">${esc(x.dates)}</span>` : ""].filter(Boolean).join(" / ");
      return `<div class="cl-entry">
        ${head ? `<p class="cl-entry-head">${head}</p>` : ""}
        ${x.description ? `<p>${rich(x.description)}</p>` : ""}
        ${has(x.bullets) ? `<ul>${x.bullets.map((b) => `<li>${rich(b)}</li>`).join("")}</ul>` : ""}
      </div>`;
    }).join("");

    const contact = [cv.phone ? `${H.phone} ${esc(cv.phone)}` : "", cv.email ? `${H.email} <a href="mailto:${esc(cv.email)}">${esc(cv.email)}</a>` : ""]
      .filter(Boolean).join('<span class="cl-dot">·</span>');

    return `
      <h1 class="cl-name">${esc(cv.name)}</h1>
      <div class="cl-banner"><div class="cl-banner-shape">${esc(cv.title)}</div></div>
      ${contact ? `<p class="cl-contact">${contact}</p>` : ""}
      <div class="cl-body">
        <div class="cl-side">${side.join("")}</div>
        <div class="cl-main">${has(cv.experience) ? `<h2>${H.experienceSlash}</h2>` : ""}${main}</div>
      </div>`;
  }

  // Minimal: one reading column. Section labels sit in a narrow left margin, content on the right,
  // so the eye runs straight down the page. One accent colour, used only for the title and labels.
  function renderMinimal(cv) {
    const contact = [];
    if (cv.location) contact.push(esc(cv.location));
    if (cv.phone) contact.push(esc(cv.phone));
    if (cv.email) contact.push(`<a href="mailto:${esc(cv.email)}">${esc(cv.email)}</a>`);
    for (const l of cv.links) {
      if (!l.url) continue;
      const shown = String(l.url).replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
      contact.push(`<a href="${esc(href(l.url))}">${esc(shown)}</a>`);
    }

    const sec = (title, body, cls = "") => `<section class="mn-sec ${cls}"><h3>${title}</h3><div class="mn-body">${body}</div></section>`;
    const out = [];

    if (has(cv.experience)) {
      out.push(sec(H.experience, cv.experience.map((x) => `<article class="mn-entry">
        <div class="mn-row"><h4>${esc(x.title)}</h4>${x.dates ? `<span class="mn-date">${esc(x.dates)}</span>` : ""}</div>
        ${x.org ? `<p class="mn-org">${esc(x.org)}</p>` : ""}
        ${x.description ? `<p class="mn-desc">${rich(x.description)}</p>` : ""}
        ${has(x.bullets) ? `<ul class="mn-bullets">${x.bullets.map((b) => `<li>${rich(b)}</li>`).join("")}</ul>` : ""}
      </article>`).join(""), "mn-exp"));
    }
    if (has(cv.education)) {
      out.push(sec(H.education, cv.education.map((e) => `<div class="mn-entry mn-compact">
        <div class="mn-row"><h4>${esc(e.degree || e.institution)}</h4>${e.dates ? `<span class="mn-date">${esc(e.dates)}</span>` : ""}</div>
        ${[e.degree ? e.institution : "", e.location].filter(Boolean).length
          ? `<p class="mn-org">${[e.degree ? e.institution : "", e.location].filter(Boolean).map(esc).join(", ")}</p>` : ""}
      </div>`).join("")));
    }
    if (has(cv.certifications)) {
      out.push(sec(H.certifications, `<ul class="mn-list">${cv.certifications.map((c) =>
        `<li><span>${rich(c.name)}</span>${c.date ? `<span class="mn-date">${esc(c.date)}</span>` : ""}</li>`).join("")}</ul>`));
    }
    if (has(cv.skills)) {
      // "Category: items" lines become a two-column list; plain lines run across.
      out.push(sec(H.skills, `<dl class="mn-skills">${cv.skills.map((s) => {
        const m = String(s).match(/^([^:]{1,40}):\s*(.+)$/);
        return m ? `<dt>${esc(m[1])}</dt><dd>${rich(m[2])}</dd>` : `<dd class="full">${rich(s)}</dd>`;
      }).join("")}</dl>`));
    }
    const langs = cv.languages.filter((l) => l.language);
    if (langs.length) {
      out.push(sec(H.languages, `<p class="mn-langs">${langs.map((l) =>
        `<span><strong>${esc(l.language)}</strong>${l.level ? ` ${esc(l.level)}` : ""}</span>`).join("")}</p>`));
    }

    return `
      <header class="mn-head">
        <h1>${esc(titleCase(cv.name))}</h1>
        ${cv.title ? `<p class="mn-title">${esc(cv.title)}</p>` : ""}
        ${contact.length ? `<div class="mn-contact"><p>${contact.map((c) => `<span>${c}</span>`).join("")}</p></div>` : ""}
      </header>
      ${out.join("")}`;
  }

  function renderPreview() {
    const doc = state.viewing || { content: state.content, design: state.design };
    const d = doc.design;
    H = HEADINGS[d.lang] || HEADINGS.en;
    cvEl.className = `cv t-${d.template}`;
    cvEl.lang = d.lang === "fr" ? "fr" : "en";
    cvEl.style.setProperty("--accent", d.accent);
    cvEl.style.setProperty("--base", `${d.fontSize}pt`);
    cvEl.style.setProperty("--font", (FONTS[d.font] || FONTS.helvetica).css);
    cvEl.innerHTML = `<div class="cv-guides" aria-hidden="true"></div>` +
      (d.template === "classic" ? renderClassic(doc.content)
        : d.template === "minimal" ? renderMinimal(doc.content) : renderModern(doc.content));
    document.title = doc.content.name ? `${titleCase(doc.content.name)} - CV` : "CV Editor";
    renderViewingBar();
    updatePrintFooter(doc.content);
    fitToPages();
  }

  // ---------- Two-page limit ----------
  const MM = 96 / 25.4;
  const PAGE_CONTENT_MM = 297 - 14 - 16 - 6; // A4 minus @page margins, minus slack for unsplittable entries
  const MAX_PAGES = 2;
  const MIN_FIT = 0.82;

  function contentHeightMm() {
    const cs = getComputedStyle(cvEl);
    return (cvEl.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) / MM;
  }

  function fitToPages() {
    let fit = 1;
    cvEl.style.setProperty("--fit", fit);
    cvEl.style.minHeight = "0";
    let pages = Math.ceil(contentHeightMm() / PAGE_CONTENT_MM);
    while (pages > MAX_PAGES && fit > MIN_FIT) {
      fit = Math.max(MIN_FIT, +(fit - 0.02).toFixed(2));
      cvEl.style.setProperty("--fit", fit);
      pages = Math.ceil(contentHeightMm() / PAGE_CONTENT_MM);
    }
    cvEl.style.minHeight = "";

    const top = parseFloat(getComputedStyle(cvEl).paddingTop) / MM;
    cvEl.querySelector(".cv-guides").innerHTML = Array.from({ length: Math.max(0, pages - 1) }, (_, i) =>
      `<div class="cv-guide" style="top:${top + PAGE_CONTENT_MM * (i + 1)}mm"><span>Page ${i + 2}</span></div>`).join("");

    const shrunk = fit < 1 ? ` · text shrunk to ${Math.round(fit * 100)}% to fit` : "";
    $("page-status").className = "page-status" + (pages > MAX_PAGES ? " over" : "");
    $("page-status").textContent = pages > MAX_PAGES
      ? `${pages} pages — over the 2-page limit, please shorten some entries`
      : `${pages} page${pages > 1 ? "s" : ""}${shrunk}`;
  }

  // Footer printed on every PDF page via CSS page-margin boxes.
  function updatePrintFooter(cv) {
    const q = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ") + '"';
    const font = `font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 8pt; color: #8a94a6; vertical-align: top;`;
    $("page-footer-style").textContent = `@media print { @page {
      @bottom-left { content: ${q(titleCase(cv.name))}; ${font} }
      @bottom-right { content: "${H.page} " counter(page) " ${H.of} " counter(pages); ${font} }
    } }`;
  }

  // ---------- Import / export / print ----------
  $("btn-print").addEventListener("click", () => window.print());

  $("btn-export").addEventListener("click", () => {
    const doc = state.viewing || { content: state.content, design: state.design };
    const blob = new Blob([JSON.stringify({ title: currentCv().title, content: doc.content, design: doc.design }, null, 2)], { type: "application/json" });
    const name = (doc.content.name || "cv").replace(/[^\w]+/g, "_").replace(/^_|_$/g, "") + "_CV.json";
    const a = el("a", { href: URL.createObjectURL(blob), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  const fileInput = $("import-file");
  $("btn-import").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      // Accepts { content, design } exports, or a bare content object from the older app.
      const content = data && data.content ? data.content : data;
      if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error("No CV content found.");
      if (isDirty() && !confirm("Replace your unsaved changes with the imported file?")) return;
      state.content = normaliseContent(content);
      if (data.design) state.design = normaliseDesign(data.design);
      state.restoredFrom = null;
      changed();
      renderAll();
    } catch (e) {
      alert("That file could not be read as a CV JSON file.\n\n" + e.message);
    }
  });

  // ---------- Boot ----------
  api("GET", "/auth/me")
    .then(({ user }) => startWorkspace(user))
    .catch(() => showAuth());
})();
