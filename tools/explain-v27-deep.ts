// fahm · explain — lecture text -> Egyptian colloquial explainer (scene plan + chapters)
// Deployed as a Supabase Edge Function. The Gemini key lives only in function secrets.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MODELS = [
  Deno.env.get("GROQ_MODEL") || "",
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
].filter((m) => m.length > 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Formal-Arabic tells. Egyptian colloquial does not use these; MSA does.
const MSA_TELLS = [
  "حيث", "إذ ", "كذلك", "بالإضافة إلى", "يتعين", "ينبغي", "يُعد", "يعد من",
  "قم ب", "قم بـ", "التي ", "الذين", "كيفية", "بشكل", "من أجل", "على الرغم",
  "في حين", "تُعتبر", "يعتبر", "يتطلب", "يجب عليك", "يمكنك أن", "ليس من",
  "هذا هو", "هذه هي", "سوف نقوم", "تم تنفيذ",
];
// Egyptian tells. If none of these show up, the text is not how he talks.
const EGY_TELLS = [
  "اللي", "مش", "بس", "ده ", "دي ", "كده", "عشان", "ازاي", "إزاي", "احنا",
  "بنعمل", "بتاع", "خلينا", "يعني", "زي ", "عايز", "هيبقى", "بقى", "كتير",
  "شوية", "دلوقتي", "أوي", "اوي", "مفيش", "لسه", "بعدين", "هتعمل", "هنعمل",
];
// Terms that must stay English. Only unambiguous translations are listed:
// transliterations (نود، روت، تري، بري أوردر) are allowed, because that is how
// the doctor says them out loud, and the screen still carries the English.
const TERM_TRANSLATIONS = {
  node: ["عقدة", "العقدة", "العقد"],
  tree: ["شجرة", "الشجرة"],
  root: ["جذر", "الجذر"],
  stack: ["مكدس", "المكدس"],
  queue: ["طابور", "قائمة انتظار"],
  array: ["مصفوفة", "المصفوفة"],
  pointer: ["مؤشر", "المؤشر"],
  variable: ["متغير", "المتغير"],
  loop: ["حلقة", "الحلقة"],
  database: ["قاعدة بيانات", "قاعدة البيانات"],
  server: ["خادم", "الخادم"],
  compiler: ["مترجم", "المترجم"],
  recursion: ["استدعاء ذاتي"],
  "linked list": ["قائمة مترابطة", "قائمة مرتبطة"],
  "hash table": ["جدول تجزئة", "جدول التجزئة"],
  "binary search": ["بحث ثنائي", "البحث الثنائي"],
  "time complexity": ["تعقيد زمني", "التعقيد الزمني"],
  function: ["دالة", "الدالة"],
};

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    chapters: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" }, summary: { type: "string" } },
        required: ["id", "title", "summary"],
      },
    },
    scenes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          chapter_id: { type: "string" },
          narration: { type: "string" },
          on_screen: { type: "array", items: { type: "string" } },
          duration_sec: { type: "integer" },
        },
        required: ["id", "chapter_id", "narration", "on_screen", "duration_sec"],
      },
    },
    terms: {
      type: "array",
      items: {
        type: "object",
        properties: { en: { type: "string" }, said: { type: "string" }, gloss: { type: "string" } },
        required: ["en", "said", "gloss"],
      },
    },
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          q: { type: "string" },
          choices: { type: "array", items: { type: "string" } },
          answer_index: { type: "integer" },
          why: { type: "string" },
        },
        required: ["q", "choices", "answer_index", "why"],
      },
    },
  },
  required: ["chapters", "scenes", "terms", "questions"],
};

function countWords(s) {
  return (s.match(/[\u0600-\u06FF]+|[A-Za-z][A-Za-z0-9_+#.-]*/g) || []).length;
}

const VISUAL_KINDS = ["tree", "code", "table", "statement"];

// One visual per scene, in one shape. Unknown or half-formed blocks degrade to
// statement rather than breaking the renderer, and tree edges that point at a
// node that does not exist are dropped here, not left for the screen to choke on.
function normaliseVisual(v) {
  const raw = v || {};
  const treeRaw = raw.tree || raw;
  const nodes = (Array.isArray(treeRaw.nodes) ? treeRaw.nodes : []).map((n, i) => ({
    id: String(n.id || ("n" + (i + 1))),
    value: String(n.value ?? n.label ?? ""),
  }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (Array.isArray(treeRaw.edges) ? treeRaw.edges : [])
    .map((e) => ({ from: String(e.from ?? e.parent ?? ""), to: String(e.to ?? e.child ?? "") }))
    .filter((e) => ids.has(e.from) && ids.has(e.to));
  const st = treeRaw.state || raw.state || {};
  const keep = (x) => (Array.isArray(x) ? x.map(String).filter((id) => ids.has(id)) : []);
  const state = {
    current: st.current != null && ids.has(String(st.current)) ? String(st.current) : (nodes[0] ? nodes[0].id : null),
    visited: keep(st.visited),
    pending: keep(st.pending),
  };

  const lines = (Array.isArray((raw.code || {}).lines) ? raw.code.lines : (Array.isArray(raw.lines) ? raw.lines : [])).map(String);
  const code = { lines, highlight: Math.max(0, Math.min(lines.length - 1, Number((raw.code || {}).highlight ?? raw.highlight ?? 0) || 0)) };

  const tRaw = raw.table || {};
  const table = {
    headers: (Array.isArray(tRaw.headers) ? tRaw.headers : []).map(String),
    rows: (Array.isArray(tRaw.rows) ? tRaw.rows : []).map((r) => (Array.isArray(r) ? r.map(String) : [String(r)])),
  };

  let kind = String(raw.kind || "").toLowerCase();
  if (VISUAL_KINDS.indexOf(kind) < 0) {
    kind = nodes.length > 0 ? "tree" : lines.length > 0 ? "code" : table.headers.length > 0 ? "table" : "statement";
  }
  if (kind === "tree" && nodes.length === 0) kind = lines.length > 0 ? "code" : "statement";
  if (kind === "code" && lines.length === 0) kind = "statement";
  if (kind === "table" && table.headers.length === 0) kind = "statement";

  if (kind === "tree") return { kind, tree: { nodes, edges, state } };
  if (kind === "code") return { kind, code };
  if (kind === "table") return { kind, table };
  return { kind: "statement" };
}

// One fixed shape, whatever the provider sent. Keys are normalised BEFORE the gate,
// so the gate checks exactly what the app will store and render.
function normalise(raw) {
  const r = raw || {};
  const chapters = (Array.isArray(r.chapters) ? r.chapters : []).map((c, i) => ({
    id: String(c.id || c.chapter_id || ("c" + (i + 1))),
    title: String(c.title || ""),
    summary: String(c.summary || ""),
  }));
  const fallbackChapter = (chapters[0] && chapters[0].id) || "c1";
  const scenes = (Array.isArray(r.scenes) ? r.scenes : []).map((s, i) => ({
    id: String(s.id || ("s" + (i + 1))),
    chapter_id: String(s.chapter_id || s.chapterId || fallbackChapter),
    narration: String(s.narration || s.text || ""),
    on_screen: Array.isArray(s.on_screen) ? s.on_screen.map(String) : (Array.isArray(s.onScreen) ? s.onScreen.map(String) : []),
    duration_sec: Number(s.duration_sec || s.duration || 12) || 12,
    audio_path: typeof s.audio_path === "string" && s.audio_path.length > 0 ? s.audio_path : null,
    visual: normaliseVisual(s.visual || s.vis || {}),
  }));
  const terms = (Array.isArray(r.terms) ? r.terms : []).map((t) => ({
    en: String(t.en || t.term || ""),
    said: String(t.said || ""),
    gloss: String(t.gloss || t.meaning || ""),
  }));
  const questions = (Array.isArray(r.questions) ? r.questions : []).map((q) => ({
    question: String(q.question || q.q || ""),
    choices: Array.isArray(q.choices) ? q.choices.map(String) : [],
    answer_index: Number(q.answer_index ?? q.answerIndex ?? 0) || 0,
    explanation: String(q.explanation || q.why || ""),
  }));
  // The glossary is shown to the student; a term nobody says is noise, not a failure.
  const said = scenes.map((s) => (s.narration || "").toLowerCase()).join(" ");
  const termsSaid = terms.filter((t) => t.en && said.includes(t.en.toLowerCase()));
  return { chapters, scenes, terms: termsSaid, questions };
}

// Returns [] when the text passes, or a list of failures in plain words.
function gate(out) {
  const problems = [];
  const narration = out.scenes.map((s) => s.narration).join(" ");
  const words = Math.max(1, countWords(narration));

  const msaHits = MSA_TELLS.filter((w) => narration.includes(w));
  const msaPer100 = (msaHits.length * 100) / words;
  if (msaHits.length >= 3 || msaPer100 >= 1.2) {
    problems.push("formal Arabic: " + msaHits.slice(0, 6).join(" / ") + " (" + msaHits.length + " hits in " + words + " words)");
  }
  const egyHits = EGY_TELLS.filter((w) => narration.includes(w));
  const egyPer100 = (egyHits.length * 100) / words;
  if (egyHits.length < 2 || egyPer100 < 1.0) {
    problems.push("not Egyptian enough: only " + egyHits.length + " colloquial markers in " + words + " words");
  }

  // A scene may gloss an English term in Arabic ("الـ tree دي شجرة binary") - that is how he
  // wants it taught. What fails is a scene that only ever says the Arabic and never the English.
  for (const s of out.scenes || []) {
    const text = s.narration || "";
    for (const [en, ars] of Object.entries(TERM_TRANSLATIONS)) {
      const translated = ars.filter((a) => text.includes(a));
      if (translated.length > 0 && !text.toLowerCase().includes(en.toLowerCase())) {
        problems.push('scene ' + s.id + " says " + translated.join(" / ") + ' but never the English "' + en + '"');
      }
    }
  }
  for (const t of out.terms || []) {
    const en = String(t.en || "").trim();
    if (!en) continue;
    if (!narration.toLowerCase().includes(en.toLowerCase())) {
      problems.push('term missing from the narration: "' + en + '"');
    }
  }

  if (!Array.isArray(out.chapters) || out.chapters.length < 1) problems.push("no chapters");
  if (!Array.isArray(out.scenes) || out.scenes.length < 2) problems.push("fewer than 2 scenes");
  const ids = new Set((out.chapters || []).map((c) => c.id));
  for (const s of out.scenes || []) {
    if (!ids.has(s.chapter_id)) problems.push("scene " + s.id + " points at unknown chapter " + s.chapter_id);
    const w = countWords(s.narration || "");
    const floor = (s.visual && s.visual.kind && s.visual.kind !== "statement") ? 5 : 8;
    if (w < floor) problems.push("scene " + s.id + " narration too short (" + w + " words)");
    if (w > 220) problems.push("scene " + s.id + " narration too long (" + w + " words)");
  }
  // A drawing that does not move is a dead lecture. Within a chapter, consecutive tree
  // scenes must not repeat the same state, and visited may only grow.
  const lastByChapter = {};
  for (const s of out.scenes || []) {
    const v = s.visual || {};
    if (v.kind !== "tree" || !v.tree) continue;
    const st = v.tree.state || {};
    const key = JSON.stringify([st.current, (st.visited || []).slice().sort(), (st.pending || []).slice().sort()]);
    const prev = lastByChapter[s.chapter_id];
    if (prev) {
      if (prev.key === key) problems.push("scene " + s.id + " shows exactly the same tree state as " + prev.id + " - nothing moves");
      const prevVisited = new Set(prev.visited);
      for (const vv of prev.visited) if (!(st.visited || []).includes(vv)) problems.push("scene " + s.id + " drops " + vv + " from visited - visited may only grow");
      const seen = new Set();
      for (const vv of (st.visited || [])) { if (seen.has(vv)) problems.push("scene " + s.id + " repeats " + vv + " in visited"); seen.add(vv); }
    }
    lastByChapter[s.chapter_id] = { id: s.id, key, visited: (st.visited || []).slice() };
  }

  for (const s of out.scenes || []) {
    const v = s.visual || {};
    if (VISUAL_KINDS.indexOf(v.kind) < 0) problems.push("scene " + s.id + " has no usable visual kind");
    if (v.kind === "tree" && (!v.tree || !Array.isArray(v.tree.nodes) || v.tree.nodes.length === 0)) problems.push("scene " + s.id + " is a tree scene with no nodes");
    if (v.kind === "code" && (!v.code || !Array.isArray(v.code.lines) || v.code.lines.length === 0)) problems.push("scene " + s.id + " is a code scene with no lines");
    if (v.kind === "table" && (!v.table || !Array.isArray(v.table.headers) || v.table.headers.length === 0)) problems.push("scene " + s.id + " is a table scene with no headers");
  }
  for (const c of out.chapters || []) {
    const mine = (out.scenes || []).filter((s) => s.chapter_id === c.id);
    const n = mine.length;
    if (n === 0) problems.push("chapter " + c.id + " (" + (c.title || "?") + ") has no scenes");
    const need = c.kind === "talk" ? 3 : 4;
    if (n > 0 && n < need) problems.push("chapter " + c.id + " is too thin: " + n + " scenes, needs " + need);
    if (n > 0 && c.kind !== "talk" && !mine.some((s) => s.visual && s.visual.kind && s.visual.kind !== "statement")) {
      problems.push("chapter " + c.id + " is visual but every scene is a statement - nothing is drawn");
    }
  }
  if (!Array.isArray(out.questions) || out.questions.length < 1) problems.push("no questions");
  return problems;
}

const RULES = [
  "You write the spoken script for a study explainer video for Egyptian university students.",
  "The listener is 19-22, studies in English, and understands the material only when it is said the way his classmates talk.",
  "",
  "HARD RULES, in order:",
  "1. Egyptian colloquial Arabic (Cairo speech), the way a smart friend explains at 1am. Never Modern Standard Arabic. Never a newsreader voice.",
  "2. Technical terms stay in English, in Latin letters: node, tree, root, stack, queue, array, pointer, function, loop, complexity. Do not translate them. A short Arabic gloss is allowed only when the English term is also in that same scene.",
  "3. Explain what a thing IS before you use it.",
  "4. Short sentences. One idea per scene. No filler, no welcome, no summary of what you are about to do.",
  "5. BANNED WORDS. Never write these Arabic words in the narration: شجرة، عقدة، جذر، مكدس، طابور، مصفوفة، مؤشر، دالة. Write tree, node, root, stack, queue, array, pointer, function instead, in Latin letters, every time. This is checked automatically and a scene that breaks it is deleted.",
];

const VISUAL_RULES = [
  "Every scene carries a `visual` block - what the viewer SEES while the narration plays.",
  "visual.kind is exactly one of: tree, code, table, statement.",
  "  tree: visual.tree = { nodes: [{id, value}], edges: [{from, to}], state: { current, visited: [], pending: [] } }. ids are n1, n2, ...; value is the key shown in the node; edges are parent to child.",
  "  code: visual.code = { lines: [\"line\", ...], highlight: 0 } where highlight is the zero-based line to light up.",
  "  table: visual.table = { headers: [\"a\"], rows: [[\"1\"]] }.",
  "  statement: { kind: \"statement\" } and nothing else.",
  "A chapter is VISUAL (about a structure or algorithm you can draw) or TALK (definitions, complexity, exam advice).",
  "In a VISUAL chapter the first scene carries the drawing and every later scene carries the SAME nodes and edges with only the state changed. A scene inside a visual chapter is never a statement, however short the sentence.",
  "The state MUST move from scene to scene: current follows the voice, visited grows and never shrinks inside a chapter.",
  "Statement is only for TALK chapters.",
  "Use code when the lecture itself shows code or numbered algorithm steps: visual.code.lines is that code, one line per entry, and highlight moves down as the narration walks it.",
  "Use table when the lecture compares cases (best, average, worst; leaf, one child, two children): visual.table.headers are the columns and rows are the cases.",
  "Do not use table for prose and do not use code for a sentence.",
  "The narration is the Arabic line the student reads under the scene. It must EXPLAIN the idea - why it works, what it costs, what breaks - not restate the English term that is already on screen. If the line only repeats the term in Arabic words, rewrite it.",
];

function outlinePrompt(text, title, subject) {
  return [
    "You are planning a study explainer video for Egyptian university students.",
    "Read the lecture text and split it into exactly 6 chapters, in teaching order. Chapters must follow the lecture, not invent material. If the text is short, split it more finely rather than merging: six chapters is required.",
    'Return ONLY this JSON: {"chapters":[{"id":"c1","title":"...","summary":"...","kind":"visual|talk"}]}',
    "id is c1, c2, ... in order. title is short and Egyptian. summary is one Egyptian line. kind is \"visual\" when the chapter is about something you can draw, \"talk\" otherwise.",
    "Lecture title: " + (title || "(none)"),
    "Subject: " + (subject || "(none)"),
    "",
    "LECTURE TEXT:",
    text.slice(0, 60000),
  ].join("\n");
}

function chapterPrompt(text, chapter, prevNarration, title, subject, feedback) {
  const lines = [
    ...RULES,
    "",
    "You are writing ONE chapter of that lecture. Do not write any other chapter.",
    "Chapter: " + JSON.stringify(chapter),
    "",
    "HOW MUCH TO WRITE. One idea per scene, never two ideas in one scene.",
    "A chapter that teaches a process (search, insert, delete, a traversal, a worked example) gets a scene for EVERY step of that process: the setup, each move, and what happens at the end.",
    "A chapter that teaches a definition or a comparison gets a scene for the definition, a scene that uses it on a concrete example, and a scene that says what goes wrong without it.",
    "Minimum: 4 scenes for a visual chapter, 3 for a talk chapter. If the chapter has more content than that, write more. Never pad: every scene must add a step, an example or a consequence.",
    "A chapter that comes back shorter than this is rejected and rewritten, so write it properly the first time.",
    "",
    ...VISUAL_RULES,
    "",
    'Return ONLY this JSON: {"scenes":[{"id":"s1","chapter_id":"' + chapter.id + '","narration":"...","on_screen":["..."],"duration_sec":12,"visual":{...}}],"terms":[{"en":"node","said":"نود","gloss":"..."}]}',
    "Scene ids start at s1 inside this chapter. terms are the technical terms used in THIS chapter only.",
  ];
  if (feedback) lines.push("", "THIS IS A REWRITE. " + feedback);
  if (prevNarration) lines.push("", "The scene just before this chapter ended with: " + prevNarration);
  lines.push("", "Lecture title: " + (title || "(none)"), "Subject: " + (subject || "(none)"), "", "LECTURE TEXT:", text.slice(0, 60000));
  return lines.join("\n");
}

function questionsPrompt(text, chapters) {
  return [
    ...RULES,
    "",
    "Write 3-5 check questions for the whole lecture. Each covers a different chapter where possible.",
    'Return ONLY this JSON: {"questions":[{"question":"...","choices":["...","..."],"answer_index":0,"explanation":"..."}]}',
    "Choices: 3-4, each under 8 words. explanation: one short Egyptian line.",
    "Chapters: " + JSON.stringify(chapters.map((c) => ({ id: c.id, title: c.title }))),
    "",
    "LECTURE TEXT:",
    text.slice(0, 40000),
  ].join("\n");
}

async function callGemini(key, model, prompt) {
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.9, maxOutputTokens: 8192, responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA },
    }),
  });
  const bodyText = await res.text();
  let body = null;
  try { body = JSON.parse(bodyText); } catch (_e) { body = null; }
  const cand = body && body.candidates && body.candidates[0];
  const text = ((cand && cand.content && cand.content.parts) || []).map((p) => p.text || "").join("");
  return { status: res.status, text, retryAfter: res.headers.get("retry-after"), detail: bodyText.slice(0, 300) };
}

async function callGroq(key, model, prompt) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.9, max_completion_tokens: 2600, response_format: { type: "json_object" } }),
  });
  const bodyText = await res.text();
  let body = null;
  try { body = JSON.parse(bodyText); } catch (_e) { body = null; }
  const ch = body && body.choices && body.choices[0];
  return { status: res.status, text: (ch && ch.message && ch.message.content) || "", retryAfter: res.headers.get("retry-after"), detail: bodyText.slice(0, 300) };
}

async function callCloudflare(key, model, prompt) {
  const account = Deno.env.get("CF_ACCOUNT_ID") || "";
  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + "/ai/run/" + model, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
    body: JSON.stringify({ messages: [{ role: "user", content: prompt }] }),
  });
  const bodyText = await res.text();
  let body = null;
  try { body = JSON.parse(bodyText); } catch (_e) { body = null; }
  const r = body && body.result;
  const text = (r && (r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || "";
  return { status: res.status, text: typeof text === "string" ? text : JSON.stringify(text), retryAfter: res.headers.get("retry-after"), detail: bodyText.slice(0, 300) };
}

async function callOpenRouter(key, model, prompt) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.9, response_format: { type: "json_object" } }),
  });
  const bodyText = await res.text();
  let body = null;
  try { body = JSON.parse(bodyText); } catch (_e) { body = null; }
  const ch = body && body.choices && body.choices[0];
  return { status: res.status, text: (ch && ch.message && ch.message.content) || "", retryAfter: res.headers.get("retry-after"), detail: bodyText.slice(0, 300) };
}

// Order matters: the biggest free daily allowance first. A provider with no key is skipped,
// never failed. A provider that answers "quota" is marked spent for this request and the
// next one takes over.
const PROVIDERS = [
  {
    name: "gemini",
    key: () => Deno.env.get("GEMINI_API_KEY") || "",
    models: () => [Deno.env.get("GEMINI_MODEL") || "", "gemini-3.5-flash-lite", "gemini-3.8-flash"].filter((m) => m.length > 0),
    call: callGemini,
  },
  {
    name: "groq",
    key: () => Deno.env.get("GROQ_API_KEY") || "",
    models: () => [Deno.env.get("GROQ_MODEL") || "", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"].filter((m) => m.length > 0),
    call: callGroq,
  },
  {
    name: "cloudflare",
    key: () => (Deno.env.get("CF_ACCOUNT_ID") && Deno.env.get("CF_API_TOKEN")) ? Deno.env.get("CF_API_TOKEN") : "",
    models: () => [Deno.env.get("CF_MODEL") || "@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
    call: callCloudflare,
  },
  {
    name: "openrouter",
    key: () => Deno.env.get("OPENROUTER_API_KEY") || "",
    models: () => [Deno.env.get("OPENROUTER_MODEL") || "meta-llama/llama-3.3-70b-instruct:free"],
    call: callOpenRouter,
  },
];

const WAITING_MESSAGE = "الشرح مستني دوره. خلصت حصة النهاردة من الشرح المجاني، وملفك محفوظ. هرجع أكمّل لوحده، ومش محتاج ترفع تاني.";


// ---------- plan cache (PDF-hash dedupe) ----------
// Two students with the same lecture PDF get the same generated plan for free:
// the hash of the source file keys one row in plan_cache, so the second student
// costs zero model tokens. Their lecture rows, progress and attempts stay their own.
const CACHE_URL = Deno.env.get("SUPABASE_URL") || "https://yxdigojoyneujiwewsaa.supabase.co";
const CACHE_KEY = Deno.env.get("FAHM_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SB_SECRET_KEY") || "";

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function cacheGet(hash) {
  if (!CACHE_KEY || !hash) return null;
  try {
    const r = await fetch(
      CACHE_URL + "/rest/v1/plan_cache?source_hash=eq." + encodeURIComponent(hash) + "&select=*",
      { headers: { apikey: CACHE_KEY, Authorization: "Bearer " + CACHE_KEY } },
    );
    if (!r.ok) return null;
    const rows = await r.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const row = rows[0];
    if (!Array.isArray(row.chapters) || row.chapters.length === 0 || !Array.isArray(row.scenes) || row.scenes.length === 0) return null;
    fetch(CACHE_URL + "/rest/v1/plan_cache?source_hash=eq." + encodeURIComponent(hash), {
      method: "PATCH",
      headers: {
        apikey: CACHE_KEY,
        Authorization: "Bearer " + CACHE_KEY,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ hits: Number(row.hits || 1) + 1, last_used_at: new Date().toISOString() }),
    }).catch(() => {});
    return row;
  } catch (_e) {
    return null;
  }
}

async function cachePut(hash, plan, provider, model) {
  if (!CACHE_KEY || !hash) return false;
  try {
    const r = await fetch(CACHE_URL + "/rest/v1/plan_cache?on_conflict=source_hash", {
      method: "POST",
      headers: {
        apikey: CACHE_KEY,
        Authorization: "Bearer " + CACHE_KEY,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify([{
        source_hash: hash,
        chapters: plan.chapters,
        scenes: plan.scenes.map((s) => ({ ...s, audio_path: null })),
        questions: plan.questions,
        terms: plan.terms,
        provider,
        model,
      }]),
    });
    return r.ok;
  } catch (_e) {
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (obj, status) => new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  let payload = {};
  try { payload = await req.json(); } catch (_e) { return json({ ok: false, error: "body must be JSON" }, 400); }
  const text = String(payload.text || "").trim();
  if (text.length < 40) return json({ ok: false, error: "text too short to explain" }, 400);

  // Same source file, same plan. The client sends the sha256 of the PDF it uploaded;
  // without one we hash the extracted text, which dedupes the same lecture just as well.
  const sourceHash = String(payload.source_hash || "").trim().toLowerCase() || (await sha256Hex(text));
  if (payload.no_cache !== true) {
    const hit = await cacheGet(sourceHash);
    if (hit) {
      return json({
        ok: true,
        cached: true,
        source_hash: sourceHash,
        provider: hit.provider,
        model: hit.model,
        chapters: hit.chapters,
        scenes: hit.scenes,
        terms: hit.terms,
        questions: hit.questions,
        chapters_failed: [],
        problems_left: [],
        notes: [],
        attempts: [],
        cache_hits: hit.hits,
      });
    }
  }

  const available = PROVIDERS.filter((p) => p.key().length > 0);
  if (available.length === 0) {
    return json({ ok: false, status: "waiting", error: "no_provider", message: WAITING_MESSAGE, source_hash: sourceHash }, 503);
  }

  const attempts = [];
  const spent = new Set();
  let sawRateLimit = false;

  const perDayLimit = (d) => /per day|per-day|\bRPD\b|\bTPD\b|daily/i.test(d || "");
  const badJsonBody = (status, d) => status === 400 && /json_validate_failed|failed_generation/i.test(d || "");

  // Two models on purpose: the first is the stronger planner, the second is a different family
  // that fails differently, so a chapter rejected by one gets a genuinely independent second try.
  const MODELS_PAIR = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"];

  const ask = async (prompt, label) => {
    let lastDetail = "";
    for (const p of available) {
      if (spent.has(p.name)) { lastDetail = lastDetail || (p.name + " spent"); continue; }
      for (const m of MODELS_PAIR) {
        let res = await p.call(p.key(), m, prompt);
        for (let b = 0; b < 4 && res.status === 429 && !perDayLimit(res.detail); b++) {
          const wait = Math.min(40, Math.max(5, Number(res.retryAfter) || 8));
          await sleep(wait * 1000);
          res = await p.call(p.key(), m, prompt);
        }
        if (res.status === 429 && perDayLimit(res.detail)) { spent.add(p.name); lastDetail = (res.detail || "").slice(0, 160); attempts.push({ step: label, provider: p.name, model: m, outcome: "daily_limit", detail: lastDetail }); break; }
        if (res.status === 200) { attempts.push({ step: label, provider: p.name, model: m, outcome: "ok" }); return { ok: true, provider: p.name, model: m, text: res.text }; }
        if (res.status === 429) { sawRateLimit = true; attempts.push({ step: label, provider: p.name, model: m, outcome: "rate_limited" }); continue; }
        lastDetail = (res.detail || "").slice(0, 160);
        attempts.push({ step: label, provider: p.name, model: m, outcome: "error", status: res.status, detail: lastDetail });
        if (res.status === 404 || badJsonBody(res.status, res.detail)) continue;
        return { ok: false, status: res.status, detail: res.detail };
      }
    }
    attempts.push({ step: label, provider: "-", model: "-", outcome: "no_provider", detail: lastDetail });
    return { ok: false, status: 0, detail: "no provider left", lastDetail };
  };

  const parseJson = (t) => { try { return JSON.parse(t); } catch (_e) { return null; } };

  // 1. outline
  const o = await ask(outlinePrompt(text, payload.title, payload.subject), "outline");
  if (!o.ok) {
    if (spent.size === available.length) return json({ ok: false, status: "waiting", error: "all_spent", message: WAITING_MESSAGE, retry_after_sec: 900, attempts }, 200);
    if (sawRateLimit) return json({ ok: false, status: "busy", error: "rate_limited", message: WAITING_MESSAGE, retry_after_sec: 60, attempts }, 200);
    return json({ ok: false, status: "rejected", error: "outline_failed", attempts }, 422);
  }
  const rawOutline = parseJson(o.text) || {};
  let chapters = (Array.isArray(rawOutline.chapters) ? rawOutline.chapters : []).map((c, i) => ({
    id: String(c.id || ("c" + (i + 1))),
    title: String(c.title || ""),
    summary: String(c.summary || ""),
    kind: String(c.kind || "").toLowerCase() === "talk" ? "talk" : "visual",
  })).slice(0, 6);
  const seenIds = new Set();
  chapters = chapters.map((c, i) => { let id = c.id; while (seenIds.has(id)) id = "c" + (i + 1) + "_" + Math.floor(Math.random() * 9); seenIds.add(id); return { ...c, id }; });
  if (chapters.length === 0) return json({ ok: false, status: "rejected", error: "no_chapters", attempts }, 422);

  // 2. questions, per lecture, asked before the chapter fan-out so a budget cap cannot lose them
  let questions = [];
  const askQuestions = async (label) => {
    const q = await ask(questionsPrompt(text, chapters), label);
    if (!q.ok) return [];
    const pq = parseJson(q.text);
    return normalise({ chapters, scenes: [], terms: [], questions: (pq && pq.questions) || [] }).questions;
  };
  questions = await askQuestions("questions");
  if (questions.length === 0) questions = await askQuestions("questions_retry");

  // 3. one call per chapter, three at a time so a burst does not blow the per-minute cap
  const chapterResults = new Array(chapters.length).fill(null);
  const chapterNotes = [];
  const pool = async (items, width, fn) => {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
      while (cursor < items.length) { const i = cursor++; chapterResults[i] = await fn(items[i], i); }
    }));
  };
  await pool(chapters, 3, async (ch) => {
    // Two calls per chapter, on purpose. Groq's free tier is 8,000 tokens per minute
    // counting prompt plus max output, so one call that tries to write a whole deep
    // chapter trips the ceiling. Two smaller calls keep every request inside it, and
    // the second one continues from the last line instead of starting over.
    const base = chapterPrompt(text, ch, "", payload.title, payload.subject, null);
    const firstAsk = base + "\n\nWrite ONLY the first 3 scenes of this chapter: the opening, the definition or setup, and the first concrete move. Stop at 3 scenes.";
    const r1 = await ask(firstAsk, "chapter:" + ch.id);
    if (!r1.ok) { chapterNotes.push({ id: ch.id, why: "provider", detail: String(r1.lastDetail || r1.detail || "").slice(0, 200) }); return { chapter: ch, ok: false, why: "provider" }; }
    const p1 = parseJson(r1.text);
    if (!p1) { chapterNotes.push({ id: ch.id, why: "bad_json", detail: String(r1.text || "").slice(0, 200) }); return { chapter: ch, ok: false, why: "bad json" }; }
    const n1 = normalise({ chapters: [ch], scenes: (p1.scenes || []).map((x) => ({ ...x, chapter_id: ch.id })), terms: p1.terms || [], questions: [] });
    let scenes = n1.scenes;
    let terms = n1.terms;
    if (scenes.length === 0) { chapterNotes.push({ id: ch.id, why: "no_scenes", detail: JSON.stringify(p1).slice(0, 200) }); return { chapter: ch, ok: true, scenes: [], terms }; }

    const last = scenes[scenes.length - 1];
    const treeBase = last.visual && last.visual.tree ? JSON.stringify({ nodes: last.visual.tree.nodes, edges: last.visual.tree.edges }) : "";
    const secondAsk = base +
      "\n\nThe scenes already written for this chapter, in order:\n" + scenes.map((x) => "- " + x.narration).join("\n") +
      (treeBase ? "\n\nThese scenes draw this tree; keep exactly these nodes and edges: " + treeBase : "") +
      "\n\nNow write the NEXT 3 to 4 scenes that continue this chapter from where those stopped. Do not repeat them and do not summarise them. Every remaining step of the process gets its own scene, and the drawing must keep moving on from the last state shown.";
    const r2 = await ask(secondAsk, "chapter2:" + ch.id);
    if (r2.ok) {
      const p2 = parseJson(r2.text);
      if (p2) {
        const n2 = normalise({ chapters: [ch], scenes: (p2.scenes || []).map((x) => ({ ...x, chapter_id: ch.id })), terms: p2.terms || [], questions: [] });
        scenes = scenes.concat(n2.scenes);
        terms = terms.concat(n2.terms);
        chapterNotes.push({ id: ch.id, why: "split", detail: n1.scenes.length + " + " + n2.scenes.length + " scenes" });
      }
    } else {
      chapterNotes.push({ id: ch.id, why: "second_call_failed", detail: String(r2.lastDetail || r2.detail || "").slice(0, 160) });
    }
    return { chapter: ch, ok: true, scenes, terms };
  });

  // 4. stitch
  const buildPlan = (drop) => {
    const kept = chapters.filter((c) => !drop.has(c.id));
    let scenes = [];
    let terms = [];
    for (const res of chapterResults) {
      if (!res || !res.ok || drop.has(res.chapter.id)) continue;
      scenes = scenes.concat(res.scenes.map((s) => ({ ...s, chapter_id: res.chapter.id })));
      terms = terms.concat(res.terms || []);
    }
    scenes = scenes.map((s, i) => ({ ...s, id: "s" + (i + 1) }));
    const byEn = new Map();
    for (const t of terms) if (t.en && !byEn.has(t.en)) byEn.set(t.en, t);
    return normalise({ chapters: kept, scenes, terms: [...byEn.values()], questions });
  };

  const failedChapters = [];
  let plan = buildPlan(new Set(failedChapters));
  let problems = gate(plan);

  // 5. one repair pass on the scenes that failed, then drop whatever still fails
  if (problems.length > 0) {
    const ids = new Set();
    for (const p of problems) { const m = /scene (s[0-9A-Za-z_-]+)/.exec(p); if (m) ids.add(m[1]); }
    // A problem that belongs to the whole lecture (register, density, a missing term) names no
    // scene. Those still deserve the repair budget, so the whole scene set is sent back.
    const globals = problems.filter((p) => !/scene (s[0-9A-Za-z_-]+)/.test(p));
    if (ids.size === 0 && globals.length > 0) for (const sc of plan.scenes) ids.add(sc.id);
    if (ids.size > 0) {
      const badScenes = plan.scenes.filter((s) => ids.has(s.id));
      const repairPrompt = [
        ...RULES, "", ...VISUAL_RULES, "",
        "Repair ONLY these scenes. Keep their ids and chapter_id exactly.",
        "Chapters: " + JSON.stringify(plan.chapters),
        "The scenes: " + JSON.stringify(badScenes),
        "Why they were rejected:",
        ...problems.map((p) => "- " + p),
        'Return ONLY this JSON: {"scenes":[...]} with the corrected versions of exactly those scenes.',
      ].join("\n");
      const rep = await ask(repairPrompt, "repair");
      if (rep.ok) {
        const rp = parseJson(rep.text);
        const patch = normalise({ chapters: plan.chapters, scenes: (rp && rp.scenes) || [], terms: [], questions: [] }).scenes;
        const byId = new Map();
        for (const s of patch) if (ids.has(s.id)) byId.set(s.id, s);
        if (byId.size === 0) { const ordered = [...ids]; patch.forEach((s, i) => { if (ordered[i]) byId.set(ordered[i], { ...s, id: ordered[i] }); }); }
        plan = { ...plan, scenes: plan.scenes.map((s) => byId.get(s.id) || s) };
        problems = gate(plan);
      }
    }
  }

  for (let pass = 0; pass < 4 && problems.length > 0; pass++) {
    const stillBad = new Set();
    for (const p of problems) {
      const m = /scene (s[0-9A-Za-z_-]+)/.exec(p);
      if (m) { const sc = plan.scenes.find((s) => s.id === m[1]); if (sc) stillBad.add(sc.chapter_id); }
    }
    for (const p of problems) {
      const m = /chapter (c[0-9A-Za-z_-]+)/.exec(p);
      if (m) stillBad.add(m[1]);
    }
    for (const c of plan.chapters) {
      if (!plan.scenes.some((s) => s.chapter_id === c.id)) stillBad.add(c.id);
    }
    const before = failedChapters.length;
    for (const id of stillBad) {
      const det = problems.filter((p) => p.includes("chapter " + id) || plan.scenes.some((s) => s.chapter_id === id && p.includes("scene " + s.id))).join(" | ").slice(0, 200);
      chapterNotes.push({ id, why: "gate", detail: det });
      failedChapters.push(id);
    }
    plan = buildPlan(new Set(failedChapters));
    problems = gate(plan);
    if (failedChapters.length === before) break;
  }

  // A lecture that lost chapters to the model budget is not a lecture. Say so.
  const providerGap = chapterNotes.filter((n) => n.why === "provider");
  if (providerGap.length > 0) {
    return json({
      ok: false,
      status: "failed",
      error: "incomplete_chapters",
      retry_after_sec: 900,
      message: "The model budget ran out before every chapter was written. Try again when it resets.",
      chapters_failed: failedChapters,
      notes: chapterNotes,
      problems_left: problems,
      attempts,
    }, 200);
  }

  // A problem that belongs to the whole lecture cannot be dropped scene by scene, and a lecture
  // in the wrong register is worse than no lecture. Fail it.
  const globalsLeft = problems.filter((p) => !/scene (s[0-9A-Za-z_-]+)/.test(p));
  if (globalsLeft.length > 0) {
    return json({
      ok: false,
      status: "rejected",
      error: "gate_failed",
      problems_left: problems,
      chapters_failed: failedChapters,
      notes: chapterNotes,
      attempts,
    }, 200);
  }

  const shipped = plan.scenes.length > 0 && plan.chapters.length > 0;
  if (!shipped) {
    if (spent.size === available.length) return json({ ok: false, status: "waiting", error: "all_spent", message: WAITING_MESSAGE, retry_after_sec: 900, attempts }, 200);
    if (sawRateLimit) return json({ ok: false, status: "busy", error: "rate_limited", message: WAITING_MESSAGE, retry_after_sec: 60, attempts }, 200);
    return json({ ok: false, status: "rejected", error: "gate_failed", attempts, problems }, 422);
  }

  const cached = await cachePut(sourceHash, plan, o.provider, o.model);

  return json({
    ok: true,
    cached: false,
    cache_saved: cached,
    source_hash: sourceHash,
    provider: o.provider,
    model: o.model,
    chapters: plan.chapters,
    scenes: plan.scenes,
    terms: plan.terms,
    questions: plan.questions,
    chapters_failed: failedChapters,
    problems_left: problems,
    notes: chapterNotes,
    attempts,
  });
});
