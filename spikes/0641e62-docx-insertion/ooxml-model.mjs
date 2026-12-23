// LIFTED VERBATIM FROM SPIKE 7506927 (spikes/7506927-docx/ooxml-model.mjs),
// then extended for spike 0641e62 with the three things an INSERTION needs
// and a substitution does not:
//   - `openTagEnd`  : byte offset just after the paragraph's <w:p ...> tag
//   - `pPrXml/pPrStart/pPrEnd` : the paragraph's own <w:pPr>, verbatim, so a
//     new paragraph can CLONE it rather than synthesize one (see README: the
//     clone is what keeps Word's required pPr child order correct)
//   - `hasSectPr`   : a paragraph whose pPr carries a <w:sectPr> is the LAST
//     paragraph of a section; inserting after it lands in the NEXT section
// Everything else is unchanged, deliberately, so the lift-to-production
// ticket still lifts one file.
//
// A character-indexed model of the visible text in an OOXML part, built
// WITHOUT reserializing the XML. Every piece carries the byte offsets of the
// text content it came from, so an edit is a splice into the original string.
//
// THE PROBLEM THIS EXISTS TO SOLVE (ticket 7506927): a single visible
// sentence in Word is split across an arbitrary number of <w:r> runs. The
// split points are driven by editing history, spellcheck state and
// formatting, not by anything semantic, and a split can land mid-word. So
// "replace this sentence" cannot be a string replace on document.xml.

const VOID = /\/>$/;

/** Scan every tag in `xml`, with a depth-tracking stack. */
export function* tags(xml) {
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const [raw, closing, name, rest] = m;
    const selfClosing = /\/\s*$/.test(rest);
    yield {
      name,
      kind: closing ? "close" : selfClosing ? "void" : "open",
      start: m.index,
      end: m.index + raw.length,
      raw,
      attrs: rest,
    };
  }
}

// Elements inside a run that contribute VISIBLE characters.
const VISIBLE_SIBLINGS = new Set(["w:tab", "w:br", "w:noBreakHyphen", "w:softHyphen", "w:cr"]);
// Elements inside a run whose text is NOT visible body text.
const INVISIBLE_TEXT = new Set(["w:delText", "w:instrText", "w:delInstrText"]);
// Elements that open a NESTED body (a text box, a shape). Paragraphs inside
// these are their own scope, not part of the enclosing paragraph.
const NESTED_BODY = new Set(["w:txbxContent"]);

/**
 * Build the paragraph list for a part.
 *
 * Returns paragraphs in document order. Each has:
 *   text      the visible text, as a user would read it
 *   pieces    [{ kind, textStart, textEnd, xmlStart, xmlEnd, runIndex, rPr, preserve }]
 *   runs      [{ xmlStart, xmlEnd, rPr }]
 *   container "body" | "tbl" | "txbx" | "txbx-fallback"
 */
export function parseParagraphs(xml) {
  const paragraphs = [];
  // Stack of open scopes. A scope is a paragraph being accumulated.
  const stack = [];
  let tblDepth = 0;
  let txbxDepth = 0;
  let inFallback = 0;
  let inChoice = 0;
  let hyperlinkDepth = 0;

  let cur = null; // current paragraph accumulator (innermost)
  const paraStack = [];
  let runStack = [];

  for (const t of tags(xml)) {
    if (t.name === "mc:Fallback") {
      if (t.kind === "open") inFallback++;
      else if (t.kind === "close") inFallback--;
    }
    if (t.name === "mc:Choice") {
      if (t.kind === "open") inChoice++;
      else if (t.kind === "close") inChoice--;
    }
    if (t.name === "w:hyperlink") {
      if (t.kind === "open") hyperlinkDepth++;
      else if (t.kind === "close") hyperlinkDepth--;
    }
    if (t.name === "w:tbl") {
      if (t.kind === "open") tblDepth++;
      else if (t.kind === "close") tblDepth--;
    }
    if (NESTED_BODY.has(t.name)) {
      if (t.kind === "open") txbxDepth++;
      else if (t.kind === "close") txbxDepth--;
    }

    if (t.name === "w:p") {
      if (t.kind === "open") {
        if (cur) paraStack.push(cur);
        cur = {
          index: paragraphs.length,
          xmlStart: t.start,
          openTagEnd: t.end,
          openTagRaw: t.raw,
          pPrXml: undefined,
          text: "",
          pieces: [],
          runs: [],
          container:
            txbxDepth > 0
              ? inFallback > 0
                ? "txbx-fallback"
                : "txbx"
              : tblDepth > 0
                ? "tbl"
                : "body",
          inFallback: inFallback > 0,
        };
        paragraphs.push(cur);
      } else if (t.kind === "close" && cur) {
        cur.xmlEnd = t.end;
        cur = paraStack.pop() ?? null;
      } else if (t.kind === "void") {
        // <w:p/> -- an empty paragraph, no text.
        paragraphs.push({
          index: paragraphs.length,
          xmlStart: t.start,
          openTagEnd: t.end,
          openTagRaw: t.raw,
          pPrXml: null,
          xmlEnd: t.end,
          text: "",
          pieces: [],
          runs: [],
          container: txbxDepth > 0 ? "txbx" : tblDepth > 0 ? "tbl" : "body",
          inFallback: inFallback > 0,
        });
      }
      continue;
    }

    // The paragraph's OWN <w:pPr>. Guarded so the nested pPr inside a
    // <w:pPrChange> (and any pPr belonging to a paragraph nested inside a
    // text box) is not mistaken for it: we only take the first one, before
    // any run or text has been seen in this paragraph.
    if (
      t.name === "w:pPr" &&
      cur &&
      cur.pPrXml === undefined &&
      cur.runs.length === 0 &&
      cur.pieces.length === 0 &&
      // NOT `runStack.length === 0`: a text box lives INSIDE a <w:r> (the
      // drawing run), so every paragraph in a text box is scanned with that
      // outer run still open. The test that matters is whether a run
      // belonging to THIS paragraph is open.
      !(runStack.length && runStack[runStack.length - 1].para === cur)
    ) {
      if (t.kind === "open") {
        const close = xml.indexOf("</w:pPr>", t.end);
        cur.pPrXml = xml.slice(t.start, close + "</w:pPr>".length);
        cur.pPrStart = t.start;
        cur.pPrEnd = close + "</w:pPr>".length;
      } else if (t.kind === "void") {
        cur.pPrXml = t.raw;
        cur.pPrStart = t.start;
        cur.pPrEnd = t.end;
      }
      if (cur.pPrXml) cur.hasSectPr = /<w:sectPr[\s>]/.test(cur.pPrXml);
      continue;
    }

    if (t.name === "w:r") {
      if (t.kind === "open") {
        runStack.push({
          para: cur,
          run: { xmlStart: t.start, rPr: null, pieceCount: 0, inHyperlink: hyperlinkDepth > 0 },
        });
        if (cur) cur.runs.push(runStack[runStack.length - 1].run);
      } else if (t.kind === "close") {
        const top = runStack.pop();
        if (top) top.run.xmlEnd = t.end;
      }
      continue;
    }

    const run = runStack.length ? runStack[runStack.length - 1] : null;
    // rPr belongs to the innermost open run, and only if that run belongs to
    // the paragraph we are accumulating.
    if (t.name === "w:rPr" && run && run.para === cur && t.kind === "open") {
      const close = xml.indexOf("</w:rPr>", t.end);
      run.run.rPr = xml.slice(t.start, close + 8);
      continue;
    }

    if (!cur) continue;

    if (t.name === "w:t" && t.kind === "open" && run && run.para === cur) {
      const close = xml.indexOf("</w:t>", t.end);
      const content = xml.slice(t.end, close);
      const decoded = decodeXml(content);
      cur.pieces.push({
        kind: "text",
        runIndex: cur.runs.indexOf(run.run),
        run: run.run,
        textStart: cur.text.length,
        textEnd: cur.text.length + decoded.length,
        xmlStart: t.end,
        xmlEnd: close,
        tagStart: t.start,
        preserve: /xml:space\s*=\s*"preserve"/.test(t.attrs),
      });
      cur.text += decoded;
      run.run.pieceCount++;
      continue;
    }
    if (t.name === "w:t" && t.kind === "void" && run && run.para === cur) {
      // <w:t/> -- empty.
      cur.pieces.push({
        kind: "text",
        runIndex: cur.runs.indexOf(run.run),
        run: run.run,
        textStart: cur.text.length,
        textEnd: cur.text.length,
        xmlStart: t.end,
        xmlEnd: t.end,
        tagStart: t.start,
        empty: true,
        preserve: false,
      });
      continue;
    }
    if (INVISIBLE_TEXT.has(t.name) && t.kind === "open" && run && run.para === cur) {
      cur.hasInvisibleText = true;
      continue;
    }
    if (VISIBLE_SIBLINGS.has(t.name) && (t.kind === "void" || t.kind === "open") && run && run.para === cur) {
      const ch = t.name === "w:tab" ? "\t" : t.name === "w:noBreakHyphen" ? "-" : "\n";
      cur.pieces.push({
        kind: "atom",
        name: t.name,
        runIndex: cur.runs.indexOf(run.run),
        run: run.run,
        textStart: cur.text.length,
        textEnd: cur.text.length + ch.length,
        xmlStart: t.start,
        xmlEnd: t.end,
      });
      cur.text += ch;
    }
  }
  return paragraphs;
}

export function decodeXml(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

export function encodeXml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
