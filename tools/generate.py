#!/usr/bin/env python3
"""fahm generator.

The deep explainer pipeline needs about fourteen model calls and roughly sixty
thousand tokens, which is eight minutes of model time at Groq's eight thousand
tokens per minute. A Supabase Edge Function is killed at about 150 seconds, so it
cannot host that. The function keeps the prompts and answers one call at a time;
this worker owns the sequence, the pacing and the gate, then writes the plan onto
the lecture row and hands it to the voice step.

Flow per lecture:
  outline -> questions -> for each chapter: scenes 1-3, then the next 3-4
  -> merge, renumber, gate (chapter floor) -> one rewrite for a thin chapter
  -> plan_cache upsert + lecture row updated, status audio_pending
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
SERVICE_KEY = os.environ["SUPABASE_SERVICE_KEY"]
FUNCTION_URL = os.environ.get("FAHM_FUNCTION_URL", SUPABASE_URL + "/functions/v1/explain")
PUBLISHABLE_KEY = os.environ.get("FAHM_PUBLISHABLE_KEY", "")
MAX_LECTURES = int(os.environ.get("FAHM_MAX_LECTURES", "2"))
BUDGET = float(os.environ.get("FAHM_BUDGET_SEC", "0"))  # 0 = no limit
PAUSE = float(os.environ.get("FAHM_MODEL_PAUSE", "6"))
CHAPTER_TRIES = int(os.environ.get("FAHM_CHAPTER_TRIES", "2"))

HEADERS = {
    "apikey": SERVICE_KEY,
    "Authorization": "Bearer " + SERVICE_KEY,
    "Content-Type": "application/json",
}

BANNED_ARABIC = ["شجرة", "عقدة", "جذر", "مكدس", "طابور", "مصفوفة", "مؤشر", "دالة"]
KINDS = {"tree", "code", "table", "steps", "diagram", "statement"}


def log(*parts):
    print(*parts, flush=True)


def sb_get(path):
    req = urllib.request.Request(SUPABASE_URL + path, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def sb_patch(path, body):
    req = urllib.request.Request(
        SUPABASE_URL + path,
        data=json.dumps(body).encode("utf-8"),
        headers={**HEADERS, "Prefer": "return=minimal"},
        method="PATCH",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status


def sb_post(path, body):
    req = urllib.request.Request(
        SUPABASE_URL + path,
        data=json.dumps(body).encode("utf-8"),
        headers={**HEADERS, "Prefer": "resolution=merge-duplicates,return=minimal"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status


def step(payload, tries=4):
    """One model call, through the function, which owns the prompts."""
    body = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json", "apikey": PUBLISHABLE_KEY, "Authorization": "Bearer " + PUBLISHABLE_KEY}
    for attempt in range(1, tries + 1):
        try:
            req = urllib.request.Request(FUNCTION_URL, data=body, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=120) as r:
                out = json.loads(r.read().decode("utf-8"))
            if out.get("ok"):
                time.sleep(PAUSE)
                return out
            log("    %s: %s" % (payload.get("step"), str(out.get("error"))[:120]))
        except Exception as exc:  # noqa: BLE001
            log("    %s attempt %d failed: %s" % (payload.get("step"), attempt, str(exc)[:120]))
        time.sleep(PAUSE * attempt)
    return None


def parse(txt):
    try:
        return json.loads(txt)
    except Exception:  # noqa: BLE001
        m = re.search(r"\{.*\}", txt or "", re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except Exception:  # noqa: BLE001
                return None
        return None


def norm_scene(raw):
    """Keep only what the player can draw, same shapes the function emits."""
    if not isinstance(raw, dict):
        return None
    narration = str(raw.get("narration") or "").strip()
    if not narration:
        return None
    visual = raw.get("visual") if isinstance(raw.get("visual"), dict) else {}
    kind = str(visual.get("kind") or "").lower()
    if kind not in KINDS:
        kind = "statement"
    scene = {
        "narration": narration,
        "on_screen": [str(x) for x in (raw.get("on_screen") or [])][:6],
        "duration_sec": int(raw.get("duration_sec") or max(6, min(45, len(narration.split()) // 2))),
        "audio_path": None,
    }
    if kind == "tree" and isinstance(visual.get("tree"), dict) and visual["tree"].get("nodes"):
        scene["visual"] = {"kind": "tree", "tree": visual["tree"]}
    elif kind == "code" and isinstance(visual.get("code"), dict) and visual["code"].get("lines"):
        scene["visual"] = {"kind": "code", "code": visual["code"]}
    elif kind == "table" and isinstance(visual.get("table"), dict) and visual["table"].get("headers"):
        scene["visual"] = {"kind": "table", "table": visual["table"]}
    elif kind == "steps" and isinstance(visual.get("steps"), dict) and len(visual["steps"].get("items") or []) >= 2:
        scene["visual"] = {"kind": "steps", "steps": visual["steps"]}
    elif kind == "diagram" and isinstance(visual.get("diagram"), dict) and len(visual["diagram"].get("nodes") or []) >= 2:
        scene["visual"] = {"kind": "diagram", "diagram": visual["diagram"]}
    else:
        # A code scene whose lines are missing would leave an empty "code view" panel on
        # the screen, which is worse than no panel: drop the promise, keep the scene.
        if kind == "code":
            scene["on_screen"] = [c for c in scene["on_screen"] if "code" not in c.lower()]
        terms = re.findall(r"[A-Za-z][A-Za-z0-9_.+#-]*", narration)
        scene["visual"] = {"kind": "statement", "label": terms[0]} if terms else {"kind": "statement"}
    return scene


def chapter_floor(ch):
    return 3 if str(ch.get("kind")) == "talk" else 4


def thin_reason(ch, scenes):
    if len(scenes) == 0:
        return "it came back with no scenes"
    need = chapter_floor(ch)
    if len(scenes) < need:
        return "it came back with %d scenes and needs at least %d" % (len(scenes), need)
    if str(ch.get("kind")) != "talk" and not any(s["visual"]["kind"] != "statement" for s in scenes):
        return "every scene is a statement and nothing is drawn"
    return None


def continuation(scenes, tree_base):
    lines = ["The scenes already written for this chapter, in order:"]
    lines += ["- " + s["narration"] for s in scenes]
    if tree_base:
        lines.append("")
        lines.append("These scenes draw this tree; keep exactly these nodes and edges: " + tree_base)
    lines.append("")
    lines.append(
        "Now write the NEXT 3 to 4 scenes that continue this chapter from where those stopped. "
        "Do not repeat them and do not summarise them. Every remaining step of the process gets its own scene, "
        "and the drawing must keep moving on from the last state shown."
    )
    return "\n".join(lines)


def tree_of(scenes):
    for s in reversed(scenes):
        v = s.get("visual") or {}
        if v.get("kind") == "tree" and v.get("tree"):
            return json.dumps({"nodes": v["tree"].get("nodes"), "edges": v["tree"].get("edges")}, ensure_ascii=False)
    return ""


def write_chapter(text, ch, title, subject):
    out = step({"text": text, "step": "chapter", "chapter": ch, "part": "1", "title": title, "subject": subject})
    if not out:
        return [], []
    first = parse(out.get("text"))
    scenes = [s for s in (norm_scene(x) for x in ((first or {}).get("scenes") or [])) if s]
    terms = [t for t in ((first or {}).get("terms") or []) if isinstance(t, dict) and t.get("en")]
    if not scenes:
        return [], terms

    for _ in range(CHAPTER_TRIES):
        if thin_reason(ch, scenes) is None:
            break
        part2 = step({
            "text": text, "step": "chapter", "chapter": ch, "part": "2",
            "continuation": continuation(scenes, tree_of(scenes)), "title": title, "subject": subject,
        })
        if not part2:
            break
        more = parse(part2.get("text"))
        added = [s for s in (norm_scene(x) for x in ((more or {}).get("scenes") or [])) if s]
        if not added:
            break
        scenes += added
        terms += [t for t in ((more or {}).get("terms") or []) if isinstance(t, dict) and t.get("en")]
        log("      %s: +%d scenes" % (ch.get("id"), len(added)))
    return scenes, terms


def gate(chapters, scenes):
    problems = []
    for ch in chapters:
        mine = [s for s in scenes if s["chapter_id"] == ch["id"]]
        need = chapter_floor(ch)
        if len(mine) < need:
            problems.append("chapter %s is thin: %d scenes, needs %d" % (ch["id"], len(mine), need))
    for s in scenes:
        words = len(s["narration"].split())
        if words < 5:
            problems.append("scene %s narration too short (%d words)" % (s["id"], words))
        for bad in BANNED_ARABIC:
            if bad in s["narration"]:
                problems.append('scene %s says "%s" in Arabic - the English term must stay' % (s["id"], bad))
                break
    return problems


def build(text, title, subject, lecture_id=None, state=None, t0=None):
    """Resumable: chapters already written are kept in the row's gen_state, so a
    run that runs out of wall clock continues where it stopped instead of starting over."""
    state = state or {}
    chapters = state.get("chapters") or []
    if not chapters:
        out = step({"text": text, "step": "outline", "title": title, "subject": subject})
        if not out:
            return None, "outline_failed"
        raw = parse(out.get("text")) or {}
        for i, c in enumerate(raw.get("chapters") or []):
            chapters.append({
                "id": str(c.get("id") or ("c%d" % (i + 1))),
                "title": str(c.get("title") or ""),
                "summary": str(c.get("summary") or ""),
                "kind": "talk" if str(c.get("kind")).lower() == "talk" else "visual",
            })
        chapters = chapters[:6]
        if not chapters:
            return None, "no_chapters"
        state["chapters"] = chapters
        if lecture_id:
            sb_patch("/rest/v1/lectures?id=eq." + lecture_id, {"gen_state": state})
        log("  outline: %d chapters" % len(chapters))
    else:
        log("  resuming with %d chapters" % len(chapters))

    questions = state.get("questions") or []
    if not questions:
        qout = step({"text": text, "step": "questions", "chapters": chapters})
        questions = (parse((qout or {}).get("text") or "") or {}).get("questions") or []
        state["questions"] = questions
        if lecture_id:
            sb_patch("/rest/v1/lectures?id=eq." + lecture_id, {"gen_state": state})
        log("  questions: %d" % len(questions))

    done = state.get("scenes_by_chapter") or {}
    terms = state.get("terms") or []
    for ch in chapters:
        if done.get(ch["id"]):
            log("  %s: already written (%d scenes)" % (ch["id"], len(done[ch["id"]])))
            continue
        if BUDGET and t0 and (time.time() - t0) > BUDGET:
            log("  out of budget, saving progress")
            state["scenes_by_chapter"] = done
            state["terms"] = terms
            if lecture_id:
                sb_patch("/rest/v1/lectures?id=eq." + lecture_id, {"gen_state": state})
            return None, "budget"
        got, t = write_chapter(text, ch, title, subject)
        for x in got:
            x["chapter_id"] = ch["id"]
        done[ch["id"]] = got
        terms += t
        state["scenes_by_chapter"] = done
        state["terms"] = terms
        if lecture_id:
            sb_patch("/rest/v1/lectures?id=eq." + lecture_id, {"gen_state": state})
        log("  %s (%s): %d scenes" % (ch["id"], ch.get("kind"), len(got)))

    scenes = []
    for ch in chapters:
        scenes += done.get(ch["id"], [])

    scenes = [dict(s, id="s%d" % (i + 1)) for i, s in enumerate(scenes)]
    seen, uniq = set(), []
    for t in terms:
        if t["en"] not in seen:
            seen.add(t["en"])
            uniq.append(t)

    problems = gate(chapters, scenes)
    return {
        "chapters": chapters,
        "scenes": scenes,
        "questions": questions,
        "terms": uniq,
        "problems": problems,
    }, None


def thin_verdict(chapters, scenes_by_chapter, tries):
    """A fragment is not a lecture, so the worker refuses to finalise one.
    ok     - at least three chapters and every chapter has a scene
    retry  - park it and plan it again on a later run
    defer  - tried enough times: fail it with a reason the app can show in Arabic"""
    min_ch = int(os.environ.get("FAHM_MIN_CHAPTERS", "3"))
    chapters = chapters or []
    empty = [c["id"] for c in chapters if not (scenes_by_chapter.get(c["id"]) or [])]
    if len(chapters) >= min_ch and not empty:
        return "ok"
    return "retry" if tries < 3 else "defer"


def main():
    rows = sb_get(
        "/rest/v1/lectures?select=id,user_id,title,subject,source_text,source_hash,gen_state"
        "&status=in.(waiting,processing)&source_text=not.is.null&order=created_at.asc&limit=%d" % MAX_LECTURES
    )
    # A lecture deferred by yesterday's cap becomes due at the next Cairo midnight.
    if len(rows) < MAX_LECTURES:
        due = sb_get(
            "/rest/v1/lectures?select=id,user_id,title,subject,source_text,source_hash,gen_state"
            "&status=eq.scheduled&scheduled_for=lte." + urllib.parse.quote(time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())) +
            "&source_text=not.is.null&order=scheduled_for.asc&limit=%d" % (MAX_LECTURES - len(rows))
        )
        for row in due:
            sb_patch("/rest/v1/lectures?id=eq." + row["id"], {"status": "processing"})
        rows += due
    if not rows:
        log("nothing queued")
        return 0
    for row in rows:
        text = row.get("source_text") or ""
        if len(text) < 40:
            log("lecture %s has no usable text" % row["id"][:8])
            sb_patch("/rest/v1/lectures?id=eq." + row["id"], {"status": "failed", "error": "no text"})
            continue
        log("lecture %s (%s)" % (row["id"][:8], row.get("title") or "untitled"))
        t0 = time.time()
        state = row.get("gen_state")
        if not isinstance(state, dict):
            state = {}  # the app writes the string "pending" here; anything not a dict is "no progress yet"
        plan, err = build(text, row.get("title"), row.get("subject"), lecture_id=row["id"], state=state, t0=t0)
        if err == "budget":
            log("  paused, will continue next run")
            continue
        if err or not plan["scenes"]:
            log("  failed: %s" % (err or "no scenes"))
            if err in ("outline_failed", "no_chapters"):
                # The model budget is gone for today. Say so on the row instead of
                # leaving the student in "waiting" pretending it is queued.
                sb_patch("/rest/v1/lectures?id=eq." + row["id"], {
                    "status": "scheduled",
                    "scheduled_for": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + 3600)),
                    "error": "model_budget",
                })
                log("  -> scheduled (model budget gone)")
            else:
                sb_patch("/rest/v1/lectures?id=eq." + row["id"], {"status": "failed", "error": err or "no scenes"})
            continue
        if plan["problems"]:
            log("  gate: %d problems, first: %s" % (len(plan["problems"]), plan["problems"][0]))
        tries = int((state or {}).get("thin_tries") or 0) + 1
        by_chapter = {}
        for sc in plan["scenes"]:
            by_chapter.setdefault(sc.get("chapter_id"), []).append(sc)
        verdict = thin_verdict(plan["chapters"], by_chapter, tries)
        if verdict != "ok":
            log("  below the floor: %d chapters, %d scenes (try %d) -> %s"
                % (len(plan["chapters"]), len(plan["scenes"]), tries, verdict))
            if verdict == "retry":
                # Park it for another pass instead of shipping a fragment.
                sb_patch("/rest/v1/lectures?id=eq." + row["id"], {
                    "status": "scheduled",
                    "scheduled_for": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + 1800)),
                    "error": "thin_plan",
                    "gen_state": {"thin_tries": tries},
                })
                log("  -> parked for another pass")
            else:
                sb_patch("/rest/v1/lectures?id=eq." + row["id"], {
                    "status": "failed",
                    "error": "too_short",
                    "gen_state": None,
                })
                log("  -> failed (too_short)")
            continue

        if row.get("source_hash"):
            try:
                sb_post("/rest/v1/plan_cache?on_conflict=source_hash", [{
                    "source_hash": row["source_hash"],
                    "chapters": plan["chapters"],
                    "scenes": plan["scenes"],
                    "questions": plan["questions"],
                    "terms": plan["terms"],
                    "provider": "groq",
                    "model": "openai/gpt-oss-120b",
                }])
            except Exception as exc:  # noqa: BLE001
                log("  cache write failed: %s" % exc)
        sb_patch("/rest/v1/lectures?id=eq." + row["id"], {
            "chapters": plan["chapters"],
            "scenes": plan["scenes"],
            "questions": plan["questions"],
            "terms": plan["terms"],
            "status": "audio_pending",
            "error": None,
            "gen_state": None,
        })
        log("  written: %d chapters, %d scenes -> audio_pending" % (len(plan["chapters"]), len(plan["scenes"])))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        log("fatal: %s" % exc)
        sys.exit(1)
