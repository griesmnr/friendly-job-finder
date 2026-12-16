// Minimal .docx (OOXML package) read/write for the spike.
//
// Design note that matters for the real engine: we NEVER reserialize XML.
// We read the parts as raw strings, splice bytes into word/document.xml (and
// header/footer parts) at known offsets, and write every OTHER part back
// byte-identical. Any XML parse-and-reserialize round trip is a formatting
// risk in itself -- namespace prefixes, attribute order, self-closing tag
// style and whitespace are all things Word wrote deliberately and some
// serializers normalise.
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";
import { readFileSync, writeFileSync } from "node:fs";

export function readDocx(path) {
  const files = unzipSync(readFileSync(path));
  return { files, order: Object.keys(files) };
}

export function partAsString(pkg, name) {
  return strFromU8(pkg.files[name]);
}

export function setPart(pkg, name, text) {
  pkg.files[name] = strToU8(text);
}

export function writeDocx(pkg, path) {
  // [Content_Types].xml first: not strictly required by ECMA-376 for the zip
  // (that is an ODF rule), but every Word-written package does it and it
  // costs nothing to match.
  const names = [...new Set(["[Content_Types].xml", ...pkg.order, ...Object.keys(pkg.files)])].filter(
    (n) => pkg.files[n] !== undefined,
  );
  const out = {};
  for (const n of names) out[n] = pkg.files[n];
  writeFileSync(path, zipSync(out, { level: 6, mtime: new Date("2026-12-15T00:00:00Z") }));
}

/** Every part that can contain editable body text. */
export function textCarryingParts(pkg) {
  return Object.keys(pkg.files).filter((n) =>
    /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(n),
  );
}
