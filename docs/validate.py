"""Checks every written lesson against docs/FORMAT.md. Run from the repo root."""
import json, re, sys, os, xml.etree.ElementTree as ET

BANNED = re.compile(r"\b(delve|leverag\w*|robust\w*|seamless\w*|game.changer)\b|in today's", re.I)
errors, count = [], 0

for course in json.load(open("courses/index.json")):
    base = f"courses/{course['slug']}"
    data = json.load(open(f"{base}/course.json"))
    titles = {l["slug"]: l["title"] for ch in data["chapters"] for l in ch["lessons"]}
    names = sorted(n for n in os.listdir(f"{base}/lessons") if n.endswith(".md")) if os.path.isdir(f"{base}/lessons") else []
    with open(f"{base}/written.json", "w") as out:
        json.dump([n[:-3] for n in names], out)
    for name in names:
        slug, count = name[:-3], count + 1
        err = lambda m: errors.append(f"{course['slug']}/{slug}: {m}")
        text = open(f"{base}/lessons/{name}").read()
        words = len(text.split())
        if slug not in titles:
            err("slug not in course.json")
            continue
        if not text.startswith(f"# {titles[slug]}\n"):
            err("H1 does not match course.json title")
        if not 1400 <= words <= 3200:
            err(f"{words} words (want 1400-3200 incl. code)")
        prose = re.sub(r"```.*?```", "", text, flags=re.S)
        if not 4 <= len(re.findall(r"^## ", prose, re.M)) <= 7:
            err("want 4-7 '##' sections")
        if "```mermaid" not in text:
            err("no mermaid diagram")
        if text.count("```") % 2:
            err("unclosed code fence")
        if re.search(r"\bimport\s+javax\.(persistence|validation|servlet|annotation|transaction)", text):
            err("javax import")
        if BANNED.search(prose):
            err(f"banned word: {BANNED.search(prose).group(0)}")
        if re.search(r"algomaster", text, re.I):
            err("mentions AlgoMaster")
        try:
            quiz = json.load(open(f"{base}/quizzes/{slug}.json"))
            qs = quiz["questions"]
            answers = [q["answer"] for q in qs]
            if len(qs) != 10:
                err(f"{len(qs)} quiz questions")
            for i, q in enumerate(qs, 1):
                if len(q["options"]) != 4 or len(set(q["options"])) != 4:
                    err(f"Q{i} needs 4 distinct options")
                if q["answer"] not in range(4) or not q["q"] or not q["explanation"]:
                    err(f"Q{i} bad answer/q/explanation")
            if set(answers) != {0, 1, 2, 3} or max(answers.count(a) for a in range(4)) > 4:
                err(f"answer positions unbalanced {answers}")
        except Exception as e:
            err(f"quiz: {e}")
        try:
            root = ET.parse(f"{base}/thumbs/{slug}.svg").getroot()
            if root.get("viewBox") != "0 0 280 160":
                err("thumb viewBox")
        except Exception as e:
            err(f"thumb: {e}")

print("\n".join(errors))
print(f"{count} lessons checked, {len(errors)} errors")
sys.exit(1 if errors or not count else 0)
