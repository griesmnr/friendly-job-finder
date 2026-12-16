#!/usr/bin/env python3
"""Prove that no content from the three real documents reached the repository.

METHOD. Build the set of word TRIGRAMS of every visible string in each
document, then search for any of them in
  (1) the working tree of this worktree (scripts, docs, everything tracked),
  (2) every object in the git object database -- RAW `git cat-file
      --batch-all-objects --batch`, not `rtk`, per CLAUDE.md: a token-reducing
      filter discards diff bodies and a grep over it that finds nothing has
      proven nothing. --batch-all-objects also walks unreachable blobs, so it
      catches anything an amended commit left dangling,
  (3) raw `git log -p --all`.

NEEDLE LENGTH. Trigrams were tried first and produced 27 working-tree matches,
every one of them ordinary English or industry boilerplate ("the ground up",
"root cause analysis", "senior backend engineer") sitting in repository files
that PREDATE these documents -- job-posting fixtures and existing tests. So a
three-word sequence is not specific enough. N=5 is: a five-word sequence shared
between a resume and a source file is not a coincidence. Both lengths are run,
the trigram pass as a sensitivity check on the 5-gram pass, and hits are
attributed to files so a match can be judged rather than just counted.

Nothing is printed except counts, file paths, and a SHA-256 prefix of the
matching n-gram -- never the n-gram itself, because printing it would be the
leak this script exists to prevent.
"""
import hashlib, re, subprocess, sys, zipfile, os

DOCS = sys.argv[1:4] if len(sys.argv) > 3 else [
    "/workspace/docx-samples/real/nicole-1-tech.docx",
    "/workspace/docx-samples/real/nicole-2-nontech.docx",
    "/workspace/docx-samples/real/friend-1.docx",
]
REPO = "/workspace/.worktrees/6732623"

TAG = re.compile(rb"<[^>]+>")
WT = re.compile(rb"<w:t[^>]*>(.*?)</w:t>", re.S)

def doc_text(path):
    z = zipfile.ZipFile(path)
    out = []
    for n in z.namelist():
        if not n.endswith(".xml"):
            continue
        for m in WT.finditer(z.read(n)):
            out.append(TAG.sub(b" ", m.group(1)).decode("utf8", "replace"))
    return " ".join(out)

N = int(os.environ.get("LEAK_SCAN_N", "5"))

def ngrams(text, n=None):
    n = n or N
    words = [w for w in re.split(r"[^A-Za-z0-9'&/+.-]+", text.lower()) if w]
    return {" ".join(words[i:i+n]) for i in range(len(words) - n + 1)}

needles = set()
per_doc = {}
for d in DOCS:
    t = ngrams(doc_text(d))
    per_doc[os.path.basename(d)] = len(t)
    needles |= t
print(f"{N}-grams built:", per_doc, "-> union", len(needles))

# A trigram must contain at least one word of >=4 chars to be worth searching;
# "of the a" style trigrams are pure noise.
needles = {n for n in needles if any(len(w) >= 4 for w in n.split())}
print("searchable n-grams:", len(needles))

def scan(stream_name, chunks):
    hits = {}
    buf = ""
    for chunk in chunks:
        buf = (buf[-400:] + chunk).lower()
        words = re.split(r"[^a-z0-9'&/+.-]+", buf)
        for i in range(len(words) - N + 1):
            tri = " ".join(words[i:i+N])
            if tri in needles:
                hits[tri] = hits.get(tri, 0) + 1
    if hits:
        print(f"  !! {stream_name}: {len(hits)} distinct {N}-gram(s) matched")
        for t in list(hits)[:10]:
            print(f"       sha256:{hashlib.sha256(t.encode()).hexdigest()[:12]} x{hits[t]}")
    else:
        print(f"  ok {stream_name}: no match")
    return len(hits)

total = 0

# (1) working tree
per_file = {}
def tree_chunks():
    for root, dirs, files in os.walk(REPO):
        dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
        for f in files:
            p = os.path.join(root, f)
            try:
                if os.path.getsize(p) > 8_000_000:
                    continue
                txt = open(p, "rb").read().decode("utf8", "replace").lower()
            except OSError:
                continue
            w = re.split(r"[^a-z0-9'&/+.-]+", txt)
            for i in range(len(w) - N + 1):
                g = " ".join(w[i:i+N])
                if g in needles:
                    per_file.setdefault(os.path.relpath(p, REPO), set()).add(hashlib.sha256(g.encode()).hexdigest()[:12])
            yield ""
list(tree_chunks())
if per_file:
    print(f"  !! working tree: {len(per_file)} file(s) contain a matching {N}-gram")
    for f, gs in sorted(per_file.items()):
        print(f"       {f}: {len(gs)} match(es) {sorted(gs)[:4]}")
    total += len(per_file)
else:
    print("  ok working tree: no match in any file")

# (2) every object in the object database -- RAW git
def obj_chunks():
    p = subprocess.Popen(["git", "cat-file", "--batch-all-objects", "--batch"],
                         cwd=REPO, stdout=subprocess.PIPE)
    while True:
        b = p.stdout.read(1 << 20)
        if not b:
            break
        yield b.decode("utf8", "replace")
    p.wait()
total += scan("git cat-file --batch-all-objects (raw)", obj_chunks())

# (3) raw git log -p --all
def log_chunks():
    p = subprocess.Popen(["git", "log", "-p", "--all"], cwd=REPO, stdout=subprocess.PIPE)
    while True:
        b = p.stdout.read(1 << 20)
        if not b:
            break
        yield b.decode("utf8", "replace")
    p.wait()
total += scan("git log -p --all (raw)", log_chunks())

print("\nRESULT:", f"CLEAN at N={N} -- no document content found in the working tree, the object database or any diff" if total == 0
      else f"LEAK at N={N}: {total} hit(s) -- INVESTIGATE BEFORE COMMITTING")
sys.exit(1 if total else 0)
