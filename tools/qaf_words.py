"""Keep the qaf on the words where it has to be heard.

The Egyptian voice reads ق as the Cairene glottal stop unless its dictionary carries an
explicit qaf reading (قناة, قمة, قانونية already do). Academic and technical spellings -
القيم, قيمة, دقة, حقيقة - fall to the glottal stop and come out as "الئيم". The front end
has a per-word override layer (the same one that separates minute from precise), so the
qaf words go there: Egyptian prosody everywhere, qaf only on the words that need it.

Run with --apply <model-dir> after the model is downloaded; it patches the front end in
place, idempotently, and then proves the patch took by phonemising a test sentence.

Every reading is written in the front end's own phoneme form and has to survive its
sandhi and stress passes: دقة as "daqːa" is rejected (the suffix makes the long consonant
illegal), دقة as "daqqa" is fine. Add words one at a time and let the validator shout.
"""
import json
import re
import subprocess
import sys
import os

QAF = {
    "اقتصاد": "qiqtesˈɑːd",
    "الرقم": "ʔirrˈaqam",
    "القانون": "ʔilqɑnˈuːn",
    "القيم": "ʔilqijam",
    "القيمة": "ʔilqˈiːma",
    "المقارنة": "ʔilmuqˈarna",
    "ثقافة": "saqˈaːfa",
    "حقيقة": "ħaqˈiːqa",
    "دقة": "dˈaqqa",
    "رقم": "rˈaqam",
    "قاعدة": "qˈaʕda",
    "قانون": "qɑnˈuːn",
    "قواعد": "qawˈaːʕed",
    "قياس": "qijˈaːs",
    "قيم": "qijam",
    "قيمة": "qˈiːma",
    "قيمته": "qˈimtu",
    "قيمتها": "qimˈitha",
    "قيمتين": "qimtˈeːn",
    "قيمها": "qijamha",
    "مقارنة": "muqaːrˈana",
    "منطق": "mˈɑnteq",
    "والقيم": "wulqˈijam",
    "وقيمتين": "wuqimteːn",
}

MARK = "QAF = {"


def patch(model_dir):
    path = os.path.join(model_dir, "code", "arz_frontend", "homographs.py")
    src = open(path, encoding="utf-8").read()
    if MARK in src:
        src = re.sub(r"QAF = \{.*?\n\}\n", "QAF = " + json.dumps(QAF, ensure_ascii=False, indent=4) + "\n", src, flags=re.S)
    else:
        src = src.replace("\ndef senses(seq, lex=None):",
                          "\n# qaf words, applied before the homograph rules\nQAF = " +
                          json.dumps(QAF, ensure_ascii=False, indent=4) + "\n\ndef senses(seq, lex=None):", 1)
        src = src.replace('''        new = _sense(i, seq, words, lex)
        if new and new != ipa:''','''        if w in QAF:
            out[i] = QAF[w]
            continue
        new = _sense(i, seq, words, lex)
        if new and new != ipa:''')
    open(path, "w", encoding="utf-8").write(src)


def prove(model_dir):
    """Phonemise a sentence and fail loudly if the qaf is missing."""
    code = ("import sys; sys.path.insert(0, %r)\n"
            "from arz_frontend.pipeline import text_to_phonemes\n"
            "print(text_to_phonemes('القيم في left أصغر من قيمة الـroot.'))\n") % os.path.join(model_dir, "code")
    env = dict(os.environ)
    env.setdefault("ARZ_ESPEAK_ROOT", os.path.join(model_dir, "espeak-arz", "build"))
    env.setdefault("DIZIONE_DATA", os.path.join(model_dir, "phonemizer"))
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=180, env=env)
    line = (out.stdout or out.stderr).strip().splitlines()[-1] if (out.stdout or out.stderr) else ""
    ok = "q" in line
    print(("qaf ok: " if ok else "QAF MISSING: ") + line)
    return ok


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] != "--apply":
        print(__doc__)
        raise SystemExit(2)
    patch(sys.argv[2])
    raise SystemExit(0 if prove(sys.argv[2]) else 1)
