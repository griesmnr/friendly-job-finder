// What happens when the uploaded "resume" is not really an editable .docx?
// The app's upload accepts .pdf/.doc/.docx today (apps/web SplashPage.tsx
// line ~805, PreferencesPage.tsx line ~1818) and apps/api does no
// content-type validation, so the engine WILL be handed all three.
import { writeFileSync, mkdirSync } from "node:fs";
import { readDocx, partAsString } from "./docx-io.mjs";
import { strToU8, zipSync } from "fflate";

mkdirSync("out", { recursive: true });
const cases = [];
const probe = (name, path) => {
  try {
    const pkg = readDocx(path);
    if (pkg.files["word/document.xml"] === undefined) {
      // NOTE: partAsString() does NOT throw here -- fflate's strFromU8 on an
      // absent entry yields empty string, so a missing main part reads as an
      // empty document. The real engine must assert part presence explicitly;
      // relying on a throw silently produces "a resume with no text".
      cases.push(`${name}: opened as a zip but word/document.xml is MISSING (partAsString returns ${JSON.stringify(partAsString(pkg, "word/document.xml"))}, it does not throw)`);
    } else {
      cases.push(`${name}: opened as a zip and has word/document.xml`);
    }
  } catch (e) {
    cases.push(`${name}: rejected at unzip -- ${e.message}`);
  }
};

writeFileSync("out/_probe-pdf.bin", "%PDF-1.4\n%fake, not a real pdf\n");
probe("a PDF renamed .docx", "out/_probe-pdf.bin");

// Word 97-2003 .doc is an OLE2 compound file, magic D0 CF 11 E0.
writeFileSync("out/_probe-doc.bin", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]));
probe("a legacy .doc (OLE2)", "out/_probe-doc.bin");

// A zip that is not an OOXML package at all.
writeFileSync("out/_probe-zip.bin", Buffer.from(zipSync({ "hello.txt": strToU8("hi") })));
probe("a plain zip", "out/_probe-zip.bin");

writeFileSync("out/_probe-empty.bin", Buffer.alloc(0));
probe("an empty file", "out/_probe-empty.bin");

probe("a real fixture", "fixtures/1-plain-single-column.docx");

console.log(cases.join("\n"));
writeFileSync("out/guard-test.txt", `${cases.join("\n")}\n`);
