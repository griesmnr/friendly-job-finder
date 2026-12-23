// Independent checks on an edited package. Each one answers a DIFFERENT
// failure mode from the ticket's "report the failure MODE" requirement.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { unzipSync, strFromU8 } from "fflate";
import mammoth from "mammoth";

/** (1) Can the container even be opened? -- "fails to open at all", layer 1. */
export function zipIntegrity(path) {
  const out = execFileSync("python3", [
    "-c",
    `import zipfile,sys
z=zipfile.ZipFile(sys.argv[1])
bad=z.testzip()
print("BAD:"+bad if bad else "ok", len(z.namelist()))`,
    path,
  ]);
  return strFromU8(out).trim();
}

/** (2) Is every XML part well formed? -- "fails to open at all", layer 2.
 *  Word rejects the document outright on a parse error. */
export function xmlWellFormed(path) {
  const out = execFileSync("python3", [
    "-c",
    `import zipfile,sys,xml.dom.minidom as M
z=zipfile.ZipFile(sys.argv[1]); errs=[]
for n in z.namelist():
    if not n.endswith(('.xml','.rels')): continue
    try: M.parseString(z.read(n))
    except Exception as e: errs.append(n+": "+str(e))
print("ok" if not errs else "\\n".join(errs))`,
    path,
  ]);
  return strFromU8(out).trim();
}

/** (3) Does an independent OOXML reader still see the document, with the new
 *  wording and without the old? -- "opens with text lost". */
export async function readBack(path) {
  const { value, messages } = await mammoth.extractRawText({ buffer: readFileSync(path) });
  return { text: value, messages: messages.map((m) => `${m.type}: ${m.message}`) };
}

/** (4) Which parts changed at the byte level? Anything beyond the one part we
 *  meant to splice is formatting risk we did not intend. */
export function changedParts(before, after) {
  const a = unzipSync(readFileSync(before));
  const b = unzipSync(readFileSync(after));
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changed = [];
  for (const n of names) {
    if (!a[n]) changed.push(`${n} (added)`);
    else if (!b[n]) changed.push(`${n} (removed)`);
    else if (Buffer.compare(Buffer.from(a[n]), Buffer.from(b[n])) !== 0) changed.push(n);
  }
  return changed;
}
