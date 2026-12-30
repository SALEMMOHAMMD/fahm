#!/usr/bin/env python3
"""fahm voice worker.

Picks up lectures whose status is audio_pending (or audio_partial), voices every
scene that has no audio yet with an Egyptian Arabic neural voice, uploads the mp3
to the private `lectures` bucket and writes the object key back into the scene.

    object key: audio-cache/{sha256(voice + narration)}.mp3  - one clip per unique
    line of narration, shared by every student with the same lecture
    scene gets: audio_path = that key, audio_sec = real duration

When every scene has audio the lecture flips to audio_ready. If some scenes could
not be voiced it flips to audio_partial, and the app falls back to the device
voice for those scenes only. A lecture with no audio at all stays audio_pending so
the next run picks it up again.

English technical terms stay in Latin letters: the voice reads them the way an
Egyptian says them, and the screen keeps the English. Only the words the engine
mangles get a respelling, and only in the text handed to the engine.
"""

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
SERVICE_KEY = os.environ["SUPABASE_SERVICE_KEY"]
VOICES = [v.strip() for v in os.environ.get("FAHM_VOICE", "ar-EG-SalmaNeural,ar-EG-ShakirNeural").split(",") if v.strip()]
VOICE = VOICES[0]  # chosen for the whole lecture in pick_voice()
BUCKET = "lectures"
MAX_LECTURES = int(os.environ.get("FAHM_MAX_LECTURES", "3"))
MAX_SCENES = int(os.environ.get("FAHM_MAX_SCENES", "40"))
SCENE_TRIES = int(os.environ.get("FAHM_SCENE_TRIES", "3"))
PAUSE = float(os.environ.get("FAHM_PAUSE", "0.6"))

HEADERS = {
    "apikey": SERVICE_KEY,
    "Authorization": "Bearer " + SERVICE_KEY,
    "Content-Type": "application/json",
}


def log(*parts):
    print(*parts, flush=True)


def sb_get(path):
    req = urllib.request.Request(SUPABASE_URL + path, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def sb_patch(path, body):
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(SUPABASE_URL + path, data=data, headers={**HEADERS, "Prefer": "return=minimal"}, method="PATCH")
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status


def sb_post(path, body):
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        SUPABASE_URL + path,
        data=data,
        headers={**HEADERS, "Prefer": "resolution=merge-duplicates,return=minimal"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status


def cache_lookup(key):
    """Same narration, same voice: the clip already exists, so it costs nothing."""
    rows = sb_get("/rest/v1/audio_cache?narration_hash=eq." + key + "&select=object_key,seconds")
    return rows[0] if rows else None


def cache_save(key, object_key, seconds):
    sb_post("/rest/v1/audio_cache", [{
        "narration_hash": key,
        "object_key": object_key,
        "seconds": seconds,
        "voice": VOICE,
    }])


def narration_key(text):
    return hashlib.sha256((VOICE + "|" + text).encode("utf-8")).hexdigest()


def upload(key, blob):
    url = SUPABASE_URL + "/storage/v1/object/" + BUCKET + "/" + urllib.parse.quote(key)
    req = urllib.request.Request(
        url,
        data=blob,
        headers={
            "apikey": SERVICE_KEY,
            "Authorization": "Bearer " + SERVICE_KEY,
            "Content-Type": "audio/mpeg",
            "x-upsert": "true",
            "cache-control": "31536000",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.status


# ---------- text the engine gets ----------

# A Latin term straight after the Arabic article is the one thing this voice
# swallows ("الـ list" came back as a different phrase), so the article goes.
ARTICLE_BEFORE_LATIN = re.compile(r"الـ\s*(?=[A-Za-z])")

# Symbols that have a spoken form an Egyptian actually says.
SYMBOLS = [
    ("≠", " مش "),
    ("=", "، يعني "),
    ("→", " يعني "),
    ("≤", " أصغر من أو يساوي "),
    ("≥", " أكبر من أو يساوي "),
    ("<", " أصغر من "),
    (">", " أكبر من "),
]

# Words the engine drops a consonant on when left in Latin. Engine text only; the
# screen still shows the English term.
ENGINE_WORDS = {
    "inorder": "إن أوردر",
    "parent": "بيرنت",
    "depth": "ديبث",
}

MARKDOWN = re.compile(r"[*_`#>\[\]]+")


def engine_text(narration):
    text = str(narration or "")
    text = MARKDOWN.sub(" ", text)
    text = ARTICLE_BEFORE_LATIN.sub("", text)
    for sym, spoken in SYMBOLS:
        text = text.replace(sym, spoken)
    for word, respelled in ENGINE_WORDS.items():
        text = re.sub(r"\b" + word + r"\b", respelled, text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def synth(text, out_path, voice=None):
    import asyncio

    import edge_tts

    async def run():
        communicate = edge_tts.Communicate(text, voice or VOICE)
        await communicate.save(out_path)

    asyncio.run(run())


def pick_voice():
    """One voice per lecture. The service refuses one voice while another works, so
    probe the list once and keep the first voice that actually returns audio."""
    global VOICE
    probe = "اختبار"
    for voice in VOICES:
        path = None
        try:
            fd, path = tempfile.mkstemp(suffix=".mp3")
            os.close(fd)
            synth(probe, path, voice)
            if os.path.getsize(path) > 2000:
                VOICE = voice
                log("voice: %s" % voice)
                return voice
        except Exception as exc:  # noqa: BLE001
            log("voice %s refused: %s" % (voice, str(exc)[:80]))
        finally:
            if path and os.path.exists(path):
                os.unlink(path)
    raise RuntimeError("no Egyptian voice answered")


def duration_of(path):
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
            capture_output=True,
            text=True,
            timeout=30,
        )
        return round(float(out.stdout.strip()), 2)
    except Exception:
        return None


def voice_scene(text):
    """Return (blob, seconds) or (None, None) after SCENE_TRIES attempts."""
    for attempt in range(1, SCENE_TRIES + 1):
        path = None
        try:
            fd, path = tempfile.mkstemp(suffix=".mp3")
            os.close(fd)
            synth(text, path)
            size = os.path.getsize(path)
            seconds = duration_of(path)
            if size < 3000 or (seconds is not None and seconds < 0.25):
                raise RuntimeError("empty or truncated audio (%d bytes, %ss)" % (size, seconds))
            with open(path, "rb") as fh:
                return fh.read(), seconds
        except Exception as exc:  # noqa: BLE001 - the service fails in several ways
            log("    attempt %d/%d failed: %s" % (attempt, SCENE_TRIES, exc))
            time.sleep(min(20, 3 * attempt))
        finally:
            if path and os.path.exists(path):
                os.unlink(path)
    return None, None


def main():
    lectures = sb_get(
        "/rest/v1/lectures?select=id,user_id,title,status,scenes"
        "&status=in.(audio_pending,audio_partial)&order=created_at.asc&limit=%d" % MAX_LECTURES
    )
    if not lectures:
        log("nothing waiting")
        return 0

    pick_voice()
    budget = MAX_SCENES
    for lec in lectures:
        if budget <= 0:
            break
        scenes = lec.get("scenes") or []
        if not scenes:
            log("lecture %s has no scenes, skipping" % lec["id"])
            continue

        todo = [s for s in scenes if not s.get("audio_path")]
        log("lecture %s (%s) - %d scenes, %d to voice" % (lec["id"], lec.get("title") or "untitled", len(scenes), len(todo)))

        for scene in todo:
            if budget <= 0:
                break
            text = engine_text(scene.get("narration"))
            if not text:
                log("  %s: empty narration, leaving silent" % scene.get("id"))
                continue
            # One clip per unique narration, shared by every student with the same
            # lecture: the second student's audio costs nothing to produce.
            hash_key = narration_key(text)
            hit = cache_lookup(hash_key)
            if hit:
                scene["audio_path"] = hit["object_key"]
                if hit.get("seconds"):
                    scene["audio_sec"] = float(hit["seconds"])
                sb_patch("/rest/v1/lectures?id=eq." + lec["id"], {"scenes": scenes})
                log("  %s: reused %s" % (scene["id"], hit["object_key"]))
                continue

            blob, seconds = voice_scene(text)
            budget -= 1
            if blob is None:
                log("  %s: could not voice, will retry next run" % scene.get("id"))
                continue
            object_key = "audio-cache/%s.mp3" % hash_key
            try:
                upload(object_key, blob)
                cache_save(hash_key, object_key, seconds)
            except Exception as exc:  # noqa: BLE001
                log("  %s: upload failed: %s" % (scene["id"], exc))
                continue
            scene["audio_path"] = object_key
            if seconds:
                scene["audio_sec"] = seconds
            sb_patch("/rest/v1/lectures?id=eq." + lec["id"], {"scenes": scenes})
            log("  %s: %s (%.1fs)" % (scene["id"], object_key, seconds or 0))
            time.sleep(PAUSE)

        voiced = sum(1 for s in scenes if s.get("audio_path"))
        if voiced == len(scenes):
            status = "audio_ready"
        elif voiced > 0:
            status = "audio_partial"
        else:
            status = "audio_pending"
        sb_patch("/rest/v1/lectures?id=eq." + lec["id"], {"status": status, "scenes": scenes})
        log("lecture %s -> %s (%d/%d voiced)" % (lec["id"], status, voiced, len(scenes)))

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        log("fatal: %s" % exc)
        sys.exit(1)
