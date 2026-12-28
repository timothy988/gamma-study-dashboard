// Plugin B — Study Dashboard (standalone, read-only).
// Legge: /api/blocks/root/children, /api/blocks/{id}/subtree,
// /api/pdf-info/{hash}, /api/annotations?scope=home.
// No AI calls or block writes; the only state is lightweight local SM-2 data
// in the browser's localStorage.

function apiHeaders(gamma) {
  return { "X-Gamma-Workspace": String(gamma?.workspace?.id || "") };
}

async function getJson(gamma, url, optional = false) {
  const response = await fetch(url, { credentials: "include", headers: apiHeaders(gamma) });
  if (!response.ok) {
    if (optional) return null;
    let detail = "";
    try {
      detail = (await response.json()).detail || "";
    } catch (_) {
      detail = "";
    }
    throw new Error(detail || `Richiesta fallita (${response.status})`);
  }
  return response.json();
}

const norm = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");

function titleOf(page, fallback = "Pagina") {
  // Il titolo della pagina in Gamma è il suo contenuto; properties.meta.title
  // è il titolo dell'articolo (es. di un PDF) e va usato solo come fallback.
  for (const candidate of [page?.content, page?.properties?.meta?.title, page?.title, page?.id]) {
    const value = String(candidate ?? "").trim();
    if (value) return value;
  }
  return fallback;
}

function pageType(page) {
  const doc = page?.properties?.doc;
  if (!doc) return "Nota";
  const format = String(doc.format || "").toLowerCase();
  if (format === "pdf" || /\.pdf$/i.test(String(doc.name || page?.content || ""))) return "PDF";
  return "File";
}

function flattenTree(root) {
  // In Gamma le pagine della libreria sono TUTTE in root.children, comprese
  // quelle archiviate nelle cartelle: root.folders contiene solo le cartelle.
  // Non filtrare per properties.doc/meta: le note pure sono pagine a tutti gli effetti.
  const folders = [];
  const parentOf = new Map();
  const walk = (nodes, path, parent = "") => {
    for (const node of nodes || []) {
      if (!node?.id) continue;
      const p = [...path, node.content || node.id];
      folders.push({ id: node.id, name: node.content || node.id, path: p.join(" / "), parent, node });
      parentOf.set(node.id, parent);
      walk(node.children, p, node.id);
    }
  };
  walk(root?.folders?.children, []);
  const labels = (root?.labels?.children || [])
    .filter((node) => node?.id)
    .map((node) => ({ id: node.id, name: node.content || node.id }));
  const pages = (root?.children || []).filter((node) => node?.id && node.kind !== "folder" && node.kind !== "label");
  return { folders, labels, parentOf, pages };
}

function subtreeIds(folderId, parentOf) {
  const children = new Map();
  for (const [id, parent] of parentOf.entries()) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
  }
  const out = new Set();
  const stack = [folderId];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id)) continue;
    out.add(id);
    for (const child of children.get(id) || []) stack.push(child);
  }
  return out;
}

async function subtreeOf(gamma, pageId, cache) {
  if (cache.has(pageId)) return cache.get(pageId);
  const promise = getJson(gamma, `/api/blocks/${pageId}/subtree`, true).then((data) => data?.block || null).catch(() => null);
  cache.set(pageId, promise);
  return promise;
}

function walkBlocks(root) {
  const rows = [];
  const walk = (block) => {
    if (!block) return;
    rows.push(block);
    for (const child of block.children || []) walk(child);
  };
  walk(root);
  return rows;
}

function pageStats(pageId, subtree) {
  const rows = walkBlocks(subtree);
  let highlights = 0;
  let notes = 0;
  let schemas = [];
  let lastActivity = null;
  for (const block of rows) {
    if (block.id === pageId || block.kind === "page") continue;
    const props = block.properties || {};
    const content = String(block.content || "").trim();
    const isHighlights = Boolean(props.pdf_position) && !props.ink && !props.text_box && !props.picture && !props.sheet;
    if (isHighlights) highlights += 1;
    else if (content && !props.picture && !props.sheet && !props.ink) notes += 1;
    const mermaid = content.match(/```mermaid\s*\n([\s\S]*?)```/i);
    if (mermaid) {
      const source = mermaid[1].trim();
      if (/^(flowchart|graph)\b/i.test(source)) schemas.push(source);
    }
    if (block.updated_at && (!lastActivity || block.updated_at > lastActivity)) lastActivity = block.updated_at;
  }
  return { highlights, notes, schemas, lastActivity };
}

function latestTime(page) {
  const candidates = [page.updated_at, page.properties?.meta?.updated_at, page.properties?.doc?.at].filter(Boolean);
  return candidates.sort().at(-1) || null;
}

function formatDate(value) {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" });
}

function daysSince(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000));
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

const SM2 = {
  day: () => +new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Rome" }).replaceAll("-", ""),
  fromDay(day) {
    const s = String(day);
    return new Date(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
  },
  add(days) {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return +date.toLocaleDateString("en-CA", { timeZone: "Europe/Rome" }).replaceAll("-", "");
  },
  review(previous, quality) {
    const ok = quality >= 3;
    const interval = !ok ? 1 : !previous || previous.reps === 1 && previous.interval === 0 ? 1 : previous.reps === 2 && previous.interval <= 1 ? 6 : Math.max(1, Math.round((previous?.interval || 1) * (previous?.ease || 2.5)));
    return {
      reps: ok ? (previous?.reps || 0) + 1 : 0,
      interval,
      ease: Math.max(1.3, (previous?.ease || 2.5) + (quality === 5 ? 0.1 : quality >= 3 ? 0 : -0.2)),
      due: SM2.add(interval),
      last: SM2.day(),
    };
  },
};

function loadReview(gamma) {
  try {
    return JSON.parse(localStorage.getItem(`timothy988.study-dashboard:${gamma?.workspace?.id || "default"}`) || "{}");
  } catch (_) {
    return {};
  }
}

function saveReview(gamma, value) {
  try {
    localStorage.setItem(`timothy988.study-dashboard:${gamma?.workspace?.id || "default"}`, JSON.stringify(value));
  } catch (_) {
    // localStorage può essere disattivato: la dashboard funziona comunque.
  }
}

function dueDateLabel(schedule) {
  if (!schedule?.due) return "";
  const date = SM2.fromDay(schedule.due);
  return date.toLocaleDateString("en-GB");
}

export default function Dashboard({ React, gamma, close, visible }) {
  const r = React.createElement;
  const [data, setData] = React.useState({ loading: true, error: "", tree: null, pages: [], review: {} });
  const subtreeCache = React.useRef(new Map());
  const [filter, setFilter] = React.useState({ kind: "all", id: "" });
  const [search, setSearch] = React.useState("");
  const [sort, setSort] = React.useState("name");
  const [onlyDue, setOnlyDue] = React.useState(false);
  const [markers, setMarkers] = React.useState({ start: "", end: "" });
  const [markerResult, setMarkerResult] = React.useState(null);
  const [refresh, setRefresh] = React.useState(0);
  const [actionError, setActionError] = React.useState("");

  React.useEffect(() => {
    if (visible === false) return undefined;
    let live = true;
    setData((prev) => ({ ...prev, loading: true, error: "" }));
    (async () => {
      try {
        const root = await getJson(gamma, "/api/blocks/root/children");
        if (!live) return;
        const tree = flattenTree(root);
        const ann = await getJson(gamma, "/api/annotations?scope=home&state=all&format=json", true);
        if (!live) return;
        const annotationCoverage = new Map();
        for (const entry of ann?.entries || []) {
          if (!entry.page_id) continue;
          const set = annotationCoverage.get(entry.page_id) || new Set();
          const pageNo = entry.where?.page;
          if (typeof pageNo === "number") set.add(pageNo);
          annotationCoverage.set(entry.page_id, set);
        }
        const cache = subtreeCache.current;
        cache.clear();
        const pages = await mapLimit(tree.pages, 6, async (page) => {
          const subtree = await subtreeOf(gamma, page.id, cache);
          const stats = pageStats(page.id, subtree);
          const doc = page.properties?.doc || {};
          const info = doc.hash ? await getJson(gamma, `/api/pdf-info/${encodeURIComponent(doc.hash)}`, true).catch(() => null) : null;
          const folders = Array.isArray(page.properties?.folders) ? page.properties.folders : [];
          const labels = Array.isArray(page.properties?.labels) ? page.properties.labels : [];
          const folderPaths = folders.map((id) => tree.folders.find((f) => f.id === id)?.path).filter(Boolean);
          return {
            id: page.id,
            title: titleOf(page),
            type: pageType(page),
            folders,
            folderPaths,
            labels,
            lastActivity: [latestTime(page), stats.lastActivity].filter(Boolean).sort().at(-1) || null,
            highlights: stats.highlights,
            notes: stats.notes,
            schemas: stats.schemas,
            pagesTotal: typeof info?.pages === "number" ? info.pages : null,
            coveredPages: annotationCoverage.get(page.id)?.size || 0,
            raw: page,
          };
        });
        if (!live) return;
        setData({ loading: false, error: "", tree, pages, review: loadReview(gamma) });
      } catch (e) {
        if (live) setData((prev) => ({ ...prev, loading: false, error: e.message || String(e) }));
      }
    })();
    return () => { live = false; };
  }, [gamma, refresh, visible]);

  const tree = data.tree;
  const pages = data.pages;
  const review = data.review;

  const folderSets = React.useMemo(() => {
    const sets = new Map();
    if (!tree) return sets;
    for (const f of tree.folders) sets.set(f.id, subtreeIds(f.id, tree.parentOf));
    return sets;
  }, [tree]);

  const folderCounts = React.useMemo(() => {
    const counts = new Map();
    if (!tree) return counts;
    for (const f of tree.folders) {
      const ids = folderSets.get(f.id) || new Set();
      counts.set(f.id, pages.filter((p) => p.folders.some((id) => ids.has(id))).length);
    }
    return counts;
  }, [tree, pages, folderSets]);

  const labelCounts = React.useMemo(() => {
    const counts = new Map();
    if (!tree) return counts;
    for (const l of tree.labels) counts.set(l.id, pages.filter((p) => p.labels.includes(l.id)).length);
    return counts;
  }, [tree, pages]);

  const libraryTotals = React.useMemo(() => {
    return pages.reduce((acc, page) => {
      acc.highlights += page.highlights;
      acc.notes += page.notes;
      acc.schemas += page.schemas.length;
      if (page.pagesTotal) {
        acc.pdfTotal += page.pagesTotal;
        acc.covered += Math.min(page.coveredPages, page.pagesTotal);
      }
      if (page.type === "PDF") acc.pdfCount += 1;
      if (page.type === "Nota") acc.noteCount += 1;
      return acc;
    }, { highlights: 0, notes: 0, schemas: 0, pdfTotal: 0, covered: 0, pdfCount: 0, noteCount: 0 });
  }, [pages]);

  const dueReviewCount = Object.values(review).filter((item) => item?.due && item.due <= SM2.day()).length;
  const reviewCount = Object.keys(review).length;
  const coveragePercent = libraryTotals.pdfTotal ? Math.round((libraryTotals.covered / libraryTotals.pdfTotal) * 100) : null;

  const scopedPages = React.useMemo(() => {
    if (!tree) return [];
    if (filter.kind === "folder") {
      if (!filter.id) return [];
      const ids = folderSets.get(filter.id);
      if (!ids) return [];
      return pages.filter((p) => p.folders.some((id) => ids.has(id)));
    }
    if (filter.kind === "label") {
      if (!filter.id) return [];
      return pages.filter((p) => p.labels.includes(filter.id));
    }
    return pages;
  }, [tree, pages, filter, folderSets]);

  const topics = [];
  if (tree) {
    if (filter.kind === "folder" && filter.id) {
      const f = tree.folders.find((x) => x.id === filter.id);
      if (f && scopedPages.length) {
        topics.push({ key: `folder:${f.id}`, name: f.path, type: "folder", typeLabel: "Folder", pages: scopedPages });
      }
    } else if (filter.kind === "label" && filter.id) {
      const l = tree.labels.find((x) => x.id === filter.id);
      if (l && scopedPages.length) {
        topics.push({ key: `label:${l.id}`, name: l.name, type: "label", typeLabel: "Label", pages: scopedPages });
      }
    } else if (filter.kind === "all") {
      for (const f of tree.folders) {
        const ids = folderSets.get(f.id) || new Set();
        const fp = scopedPages.filter((p) => p.folders.some((id) => ids.has(id)));
        if (fp.length) topics.push({ key: `folder:${f.id}`, name: f.path, type: "folder", typeLabel: "Folder", pages: fp });
      }
      for (const l of tree.labels) {
        const lp = scopedPages.filter((p) => p.labels.includes(l.id));
        if (lp.length) topics.push({ key: `label:${l.id}`, name: l.name, type: "label", typeLabel: "Label", pages: lp });
      }
      // Le pagine non archiviate in nessuna cartella non devono sparire dalla vista «All».
      const filedIds = new Set();
      for (const f of tree.folders) {
        const ids = folderSets.get(f.id) || new Set();
        for (const page of scopedPages) {
          if (page.folders.some((id) => ids.has(id))) filedIds.add(page.id);
        }
      }
      const unfiled = scopedPages.filter((p) => !filedIds.has(p.id));
      if (unfiled.length) topics.push({ key: "unfiled", name: "Unfiled", type: "unfiled", typeLabel: "Unfiled", pages: unfiled });
      if (!topics.length && scopedPages.length) {
        topics.push({ key: "all", name: "Libreria", type: "library", typeLabel: "Libreria", pages: scopedPages });
      }
    }
  }

  const topicStats = (topic) => {
    const total = topic.pages.length;
    const highlights = topic.pages.reduce((n, p) => n + p.highlights, 0);
    const notes = topic.pages.reduce((n, p) => n + p.notes, 0);
    const schemas = topic.pages.flatMap((p) => p.schemas);
    const last = topic.pages.map((p) => p.lastActivity).filter(Boolean).sort().at(-1) || null;
    const pagesWithKnown = topic.pages.filter((p) => p.pagesTotal);
    const pdfTotal = pagesWithKnown.reduce((n, p) => n + p.pagesTotal, 0);
    const covered = pagesWithKnown.reduce((n, p) => n + Math.min(p.coveredPages, p.pagesTotal), 0);
    const schedule = review[topic.key];
    const due = schedule?.due ? schedule.due <= SM2.day() : null;
    return { total, highlights, notes, schemas, last, pdfTotal, covered, due, schedule };
  };

  const searchNeedle = norm(search);
  const nowDay = SM2.day();
  const visibleTopics = topics
    .map((topic) => ({ topic, stats: topicStats(topic) }))
    .filter(({ topic, stats }) => {
      if (onlyDue && !(stats.schedule && stats.schedule.due <= nowDay)) return false;
      if (!searchNeedle) return true;
      if (norm(topic.name).includes(searchNeedle)) return true;
      return topic.pages.some((p) => norm(p.title).includes(searchNeedle));
    })
    .sort((a, b) => {
      if (sort === "recent") {
        const av = a.stats.last || "";
        const bv = b.stats.last || "";
        if (av !== bv) return av < bv ? 1 : -1;
      } else if (sort === "due") {
        const ar = a.stats.due ? 0 : a.stats.schedule ? 1 : 2;
        const br = b.stats.due ? 0 : b.stats.schedule ? 1 : 2;
        if (ar !== br) return ar - br;
        const ad = a.stats.schedule?.due ?? Number.MAX_SAFE_INTEGER;
        const bd = b.stats.schedule?.due ?? Number.MAX_SAFE_INTEGER;
        if (ad !== bd) return ad - bd;
      }
      return a.topic.name.localeCompare(b.topic.name, "it", { sensitivity: "base" });
    });

  const hasActiveFilters = filter.kind !== "all" || Boolean(search.trim()) || onlyDue;
  const resetFilters = () => {
    setFilter({ kind: "all", id: "" });
    setSearch("");
    setOnlyDue(false);
  };

  const markReviewed = (key) => {
    const next = { ...review, [key]: SM2.review(review[key], 4) };
    setData((prev) => ({ ...prev, review: next }));
    saveReview(gamma, next);
  };

  const canOpenPage = typeof gamma?.workspace?.openPage === "function";
  const openPage = async (id) => {
    if (!canOpenPage) return;
    setActionError("");
    try {
      await gamma.workspace.openPage(id);
    } catch (e) {
      setActionError(e.message || String(e));
    }
  };

  const canFindChapter = Boolean(tree && markers.start.trim() && markers.end.trim()) && !markerResult?.loading;
  const findChapter = async () => {
    if (!tree || !markers.start.trim() || !markers.end.trim()) return;
    setMarkerResult({ loading: true });
    const start = norm(markers.start);
    const end = norm(markers.end);
    try {
      const results = await mapLimit(pages, 6, async (page) => {
        const subtree = await subtreeOf(gamma, page.id, subtreeCache.current);
        const content = norm(walkBlocks(subtree).map((b) => b.content).join("\n"));
        return { page, hasStart: content.includes(start), hasEnd: content.includes(end) };
      });
      let startIndex = -1;
      let endIndex = -1;
      results.forEach((result, index) => {
        if (startIndex < 0 && result.hasStart) startIndex = index;
        if (result.hasEnd) endIndex = index;
      });
      const hasStart = startIndex >= 0;
      const hasEnd = endIndex >= 0;
      const invalidOrder = hasStart && hasEnd && endIndex < startIndex;
      const chapterPages = hasStart && hasEnd && !invalidOrder
        ? results.slice(startIndex, endIndex + 1).map((item) => ({ id: item.page.id, title: item.page.title }))
        : [];
      setMarkerResult({
        loading: false,
        hasStart,
        hasEnd,
        invalidOrder,
        pages: chapterPages,
      });
    } catch (e) {
      setMarkerResult({ loading: false, error: e.message || String(e) });
    }
  };

  const b = "gsd-btn";
  const errorAlert = data.error && r("div", { className: "gsd-alert gsd-alert-error", role: "alert" },
    r("strong", null, "Unable to refresh the dashboard"),
    r("span", null, data.error),
    r("button", { type: "button", className: `${b} gsd-btn-sm`, onClick: () => setRefresh((n) => n + 1) }, "Riprova")
  );

  const header = r("header", { className: "gsd-header" },
    r("div", null,
      r("div", { className: "gsd-eyebrow" }, "Gamma · Study Dashboard"),
      r("h2", { className: "gsd-title" }, "Study Dashboard"),
      r("p", { className: "gsd-subtitle" }, "Read-only library overview: latest activity, highlights and notes, coverage and existing diagrams. SM-2 reviews are saved only in this browser.")
    ),
    r("div", { className: "gsd-actions" },
      r("button", {
        type: "button",
        className: b,
        disabled: data.loading,
        onClick: () => setRefresh((n) => n + 1),
      }, data.loading ? "Refreshing…" : "Refresh"),
      close && r("button", { type: "button", className: `${b} gsd-btn-ghost`, onClick: close }, "Close")
    )
  );

  const skeleton = r("div", { className: "gsd-skeleton-grid", "aria-label": "Caricamento del cruscotto" },
    [0, 1, 2].map((i) => r("div", { key: i, className: "gsd-skeleton" }))
  );

  const summary = r("div", { className: "gsd-summary" },
    r("div", { className: "gsd-metric" },
      r("span", { className: "gsd-metric-value" }, pages.length),
      r("span", { className: "gsd-metric-label" }, "Pages"),
      r("span", { className: "gsd-metric-sub" }, `${libraryTotals.pdfCount} PDF · ${libraryTotals.noteCount} note`)
    ),
    r("div", { className: "gsd-metric" },
      r("span", { className: "gsd-metric-value" }, libraryTotals.highlights),
      r("span", { className: "gsd-metric-label" }, "Highlights"),
      r("span", { className: "gsd-metric-sub" }, "Highlights in your pages")
    ),
    r("div", { className: "gsd-metric" },
      r("span", { className: "gsd-metric-value" }, libraryTotals.notes),
      r("span", { className: "gsd-metric-label" }, "Note"),
      r("span", { className: "gsd-metric-sub" }, "Text blocks and notes")
    ),
    r("div", { className: "gsd-metric" },
      r("span", { className: "gsd-metric-value" }, libraryTotals.schemas),
      r("span", { className: "gsd-metric-label" }, "Diagrams"),
      r("span", { className: "gsd-metric-sub" }, "Existing Mermaid blocks")
    ),
    r("div", { className: "gsd-metric" },
      r("span", { className: "gsd-metric-value" }, coveragePercent === null ? "—" : `${coveragePercent}%`),
      r("span", { className: "gsd-metric-label" }, "Annotated coverage"),
      r("span", { className: "gsd-metric-sub" }, libraryTotals.pdfTotal ? `${libraryTotals.covered}/${libraryTotals.pdfTotal} pagine PDF` : "No PDFs in the library")
    ),
    r("div", { className: "gsd-metric gsd-metric-accent" },
      r("span", { className: "gsd-metric-value" }, dueReviewCount),
      r("span", { className: "gsd-metric-label" }, "Reviews due"),
      r("span", { className: "gsd-metric-sub" }, reviewCount ? `${reviewCount} groups with history` : "No reviews recorded")
    )
  );

  const segmented = r("div", { className: "gsd-segmented", role: "group", "aria-label": "Vista" },
    [
      { kind: "all", label: "All" },
      { kind: "folder", label: "Folder" },
      { kind: "label", label: "Label" },
    ].map((item) => r("button", {
      key: item.kind,
      type: "button",
      className: "gsd-seg" + (filter.kind === item.kind ? " is-active" : ""),
      "aria-pressed": filter.kind === item.kind,
      onClick: () => setFilter({ kind: item.kind, id: "" }),
    }, item.label))
  );

  const toolbar = r("section", { className: "gsd-toolbar" },
    r("div", { className: "gsd-toolbar-grid" },
      r("label", { className: "gsd-field gsd-field-grow" },
        r("span", { className: "gsd-field-label" }, "Search"),
        r("input", {
          type: "search",
          className: "gsd-input",
          value: search,
          placeholder: "Search a group or page…",
          onChange: (e) => setSearch(e.target.value),
        })
      ),
      r("div", { className: "gsd-field" },
        r("span", { className: "gsd-field-label" }, "Vista"),
        segmented
      ),
      filter.kind === "folder" && r("label", { className: "gsd-field" },
        r("span", { className: "gsd-field-label" }, "Folder"),
        r("select", {
          className: "gsd-select",
          value: filter.id,
          disabled: !tree?.folders?.length,
          onChange: (e) => setFilter({ kind: "folder", id: e.target.value }),
        },
          r("option", { value: "" }, tree?.folders?.length ? "Choose a folder…" : "No folders"),
          (tree?.folders || []).map((f) => r("option", { key: f.id, value: f.id }, `${f.path} (${folderCounts.get(f.id) || 0})`))
        )
      ),
      filter.kind === "label" && r("label", { className: "gsd-field" },
        r("span", { className: "gsd-field-label" }, "Label"),
        r("select", {
          className: "gsd-select",
          value: filter.id,
          disabled: !tree?.labels?.length,
          onChange: (e) => setFilter({ kind: "label", id: e.target.value }),
        },
          r("option", { value: "" }, tree?.labels?.length ? "Choose a label…" : "No labels"),
          (tree?.labels || []).map((l) => r("option", { key: l.id, value: l.id }, `${l.name} (${labelCounts.get(l.id) || 0})`))
        )
      ),
      r("label", { className: "gsd-field" },
        r("span", { className: "gsd-field-label" }, "Sort"),
        r("select", { className: "gsd-select", value: sort, onChange: (e) => setSort(e.target.value) },
          r("option", { value: "name" }, "Name"),
          r("option", { value: "recent" }, "Latest activity"),
          r("option", { value: "due" }, "Review due")
        )
      ),
      r("label", { className: "gsd-toggle" },
        r("input", {
          type: "checkbox",
          checked: onlyDue,
          onChange: (e) => setOnlyDue(e.target.checked),
        }),
        r("span", null, "Reviews due only")
      ),
      hasActiveFilters && r("button", {
        type: "button",
        className: `${b} gsd-btn-sm gsd-btn-ghost`,
        onClick: resetFilters,
      }, "Clear filters")
    )
  );

  const emptyMessage = !pages.length
    ? "The library has no pages."
    : filter.kind === "folder" && !filter.id
      ? "Scegli una cartella per vedere i suoi groups di studio."
      : filter.kind === "label" && !filter.id
        ? "Scegli una label per vedere i suoi groups di studio."
        : scopedPages.length === 0
          ? "La cartella o label scelta non contiene pagine."
          : "No groups match the current filters.";

  const topicsBlock = r("div", { className: "gsd-topics" },
    r("div", { className: "gsd-list-head" },
      r("div", null,
        r("h3", { className: "gsd-list-title" }, "Gruppi di studio"),
        r("p", { className: "gsd-list-sub" }, "Cartelle, label e pagine senza cartella: ogni groups ha il proprio storico SM-2.")
      ),
      r("span", { className: "gsd-pill" }, `${visibleTopics.length} ${visibleTopics.length === 1 ? "groups" : "groups"}`)
    ),
    visibleTopics.map(({ topic, stats }) => {
      const t = stats;
      const pct = t.pdfTotal ? Math.round((t.covered / t.pdfTotal) * 100) : null;
      const dueBadge = t.due
        ? r("span", { className: "gsd-badge gsd-badge-due" }, "Review due")
        : t.schedule
          ? r("span", { className: "gsd-badge gsd-badge-ok" }, "Up to date")
          : r("span", { className: "gsd-badge gsd-badge-muted" }, "Never reviewed");
      const lastDays = daysSince(t.last);
      return r("article", { key: topic.key, className: "gsd-topic" },
        r("div", { className: "gsd-topic-head" },
          r("div", { className: "gsd-topic-heading" },
            r("div", { className: "gsd-topic-name-row" },
              r("h3", { className: "gsd-topic-name" }, topic.name),
              r("span", { className: "gsd-kind" }, topic.typeLabel)
            ),
            r("div", { className: "gsd-topic-sub" },
              `Latest activity: ${formatDate(t.last)}${lastDays !== null ? ` (${lastDays} g fa)` : ""}`
            )
          ),
          r("div", { className: "gsd-topic-actions" },
            dueBadge,
            r("button", {
              type: "button",
              className: `${b} gsd-btn-sm` + (t.due ? " gsd-btn-primary" : ""),
              onClick: () => markReviewed(topic.key),
            }, t.due ? "Reviewed today" : "Mark as reviewed")
          )
        ),
        r("div", { className: "gsd-topic-stats" },
          r("div", { className: "gsd-stat" },
            r("span", { className: "gsd-stat-value" }, t.total),
            r("span", { className: "gsd-stat-label" }, "Pages")
          ),
          r("div", { className: "gsd-stat" },
            r("span", { className: "gsd-stat-value" }, t.highlights),
            r("span", { className: "gsd-stat-label" }, "Highlights")
          ),
          r("div", { className: "gsd-stat" },
            r("span", { className: "gsd-stat-value" }, t.notes),
            r("span", { className: "gsd-stat-label" }, "Note")
          ),
          r("div", { className: "gsd-stat" },
            r("span", { className: "gsd-stat-value" }, t.schemas.length),
            r("span", { className: "gsd-stat-label" }, "Diagrams")
          )
        ),
        r("div", { className: "gsd-coverage" },
          r("div", { className: "gsd-coverage-head" },
            r("span", null, "Annotated coverage"),
            r("span", { className: "gsd-coverage-value" }, pct === null ? "n/d" : `${t.covered}/${t.pdfTotal} · ${pct}%`)
          ),
          pct !== null && r("div", {
            className: "gsd-coverage-bar",
            role: "progressbar",
            "aria-label": "Annotated coverage",
            "aria-valuemin": 0,
            "aria-valuemax": 100,
            "aria-valuenow": pct,
          }, r("span", { className: "gsd-coverage-fill", style: { width: `${Math.max(0, Math.min(100, pct))}%` } }))
        ),
        r("div", { className: "gsd-topic-meta" },
          r("span", null, t.schedule ? `SM-2: prossimo ripasso ${dueDateLabel(t.schedule)}${t.due ? " (da fare)" : ""}` : "SM-2: nessun ripasso registrato")
        ),
        r("details", { className: "gsd-details" },
          r("summary", null, `Pages del groups (${t.total})`),
          r("div", { className: "gsd-page-list" },
            topic.pages.map((page) => r("div", { key: page.id, className: "gsd-page-row" },
              r("div", { className: "gsd-page-main" },
                r("span", { className: "gsd-page-title" }, page.title),
                r("span", { className: "gsd-page-meta" },
                  `${page.type} · ${page.highlights} highlight · ${page.notes} note · ${page.schemas.length} schemi`
                  + (page.pagesTotal ? ` · ${Math.min(page.coveredPages, page.pagesTotal)}/${page.pagesTotal} pagine annotate` : "")
                  + ((topic.type === "label" || topic.type === "unfiled") && page.folderPaths.length ? ` · ${page.folderPaths.join(" / ")}` : "")
                )
              ),
              canOpenPage && r("button", {
                type: "button",
                className: `${b} gsd-btn-sm gsd-btn-ghost`,
                onClick: () => openPage(page.id),
              }, "Open")
            ))
          )
        ),
        t.schemas.length > 0 && r("details", { className: "gsd-details" },
          r("summary", null, `Diagrams già presenti (${t.schemas.length})`),
          t.schemas.map((schema, index) => r("pre", { key: index, className: "gsd-code" }, schema))
        )
      );
    }),
    visibleTopics.length === 0 && r("div", { className: "gsd-empty" },
      r("strong", null, "No groups to show"),
      r("span", null, emptyMessage),
      hasActiveFilters && r("button", { type: "button", className: `${b} gsd-btn-sm`, onClick: resetFilters }, "Clear filters")
    )
  );

  const markerPageLabel = markerResult?.pages?.length
    ? markerResult.pages.length === 1 || markerResult.pages[0].title === markerResult.pages[markerResult.pages.length - 1].title
      ? markerResult.pages[0].title
      : `${markerResult.pages[0].title} → ${markerResult.pages[markerResult.pages.length - 1].title}`
    : "";

  const markerBlock = r("section", { className: "gsd-marker-card" },
    r("div", { className: "gsd-marker-head" },
      r("div", null,
        r("h3", { className: "gsd-list-title" }, "Find a chapter"),
        r("p", { className: "gsd-list-sub" }, "Enter start and end markers: the dashboard shows the page range the generator would use for that chapter.")
      )
    ),
    r("div", { className: "gsd-marker-grid" },
      r("label", { className: "gsd-field" },
        r("span", { className: "gsd-field-label" }, "Marker di apertura"),
        r("input", {
          className: "gsd-input",
          value: markers.start,
          placeholder: "Text that starts the chapter",
          onChange: (e) => { setMarkers({ ...markers, start: e.target.value }); setMarkerResult(null); },
        })
      ),
      r("label", { className: "gsd-field" },
        r("span", { className: "gsd-field-label" }, "Marker di chiusura"),
        r("input", {
          className: "gsd-input",
          value: markers.end,
          placeholder: "Text that ends the chapter",
          onChange: (e) => { setMarkers({ ...markers, end: e.target.value }); setMarkerResult(null); },
        })
      ),
      r("button", {
        type: "button",
        className: `${b} gsd-btn-primary`,
        disabled: !canFindChapter,
        onClick: findChapter,
      }, markerResult?.loading ? "Cerco…" : "Search chapter")
    ),
    markerResult?.error && r("div", { className: "gsd-alert gsd-alert-error", role: "alert" }, markerResult.error),
    markerResult?.loading && r("div", { className: "gsd-loading", role: "status" },
      r("span", { className: "gsd-spinner" }), "Scanning library pages…"
    ),
    markerResult && !markerResult.loading && !markerResult.error && markerResult.pages.length > 0 && r("div", { className: "gsd-marker-result" },
      r("div", { className: "gsd-marker-summary" },
        r("strong", null, `${markerResult.pages.length} ${markerResult.pages.length === 1 ? "Page" : "Pages"} in the chapter`),
        r("span", null, markerPageLabel)
      ),
      markerResult.pages.length > 1 && r("details", { className: "gsd-details" },
        r("summary", null, "View chapter pages"),
        r("ol", { className: "gsd-marker-pages" },
          markerResult.pages.map((page) => r("li", { key: page.id },
            canOpenPage
              ? r("button", { type: "button", className: "gsd-page-link", onClick: () => openPage(page.id) }, page.title)
              : page.title
          ))
        )
      )
    ),
    markerResult && !markerResult.loading && !markerResult.error && markerResult.pages.length === 0 && r("div", { className: "gsd-empty gsd-empty-sm" },
      r("strong", null, "Capitolo non trovato"),
      r("span", null,
        markerResult.invalidOrder
          ? "Il marker di chiusura compare prima di quello di apertura."
          : !markerResult.hasStart && !markerResult.hasEnd
            ? "Neither marker was found in the library pages."
            : !markerResult.hasStart
              ? "Marker di apertura non trovato."
              : "Marker di chiusura non trovato."
      )
    )
  );

  return r("section", { className: "gsd-root" },
    header,
    errorAlert,
    actionError && r("div", { className: "gsd-alert gsd-alert-error", role: "alert" },
      r("strong", null, "Operation failed"),
      r("span", null, actionError)
    ),
    data.loading && !pages.length && skeleton,
    tree && pages.length > 0 && r("div", { className: "gsd-content" },
      summary,
      toolbar,
      topicsBlock,
      markerBlock
    ),
    !data.loading && tree && pages.length === 0 && !data.error && r("div", { className: "gsd-empty" },
      r("strong", null, "The library is empty"),
      r("span", null, "Create a page in Gamma, then press “Refresh”.")
    ),
    data.loading && pages.length > 0 && r("div", { className: "gsd-loading gsd-loading-inline" },
      r("span", { className: "gsd-spinner" }), "Aggiorno la libreria…"
    )
  );
}
