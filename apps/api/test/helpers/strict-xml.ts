/**
 * A tiny, independent XML 1.0 conformance check -- test-only, used to prove
 * a writer's OUTPUT is well-formed by PARSING it, not by inspecting it for
 * the specific bytes a fix happens to drop (ticket 10d38bc, gap A).
 *
 * WHY THIS EXISTS RATHER THAN A LIBRARY. NOT because no such library is
 * available in this workspace at all -- `saxes@6.0.0` sits in the root
 * `node_modules/.pnpm` (pulled in transitively, by apps/web's `jsdom`) and
 * genuinely rejects a raw U+FFFE or a bare C0 control
 * (`"1:5: disallowed character."`, pure JS, no build step) -- but it is not
 * a DECLARED dependency of `apps/api`, and this workspace's pnpm layout is
 * non-hoisted: a test in `apps/api` cannot `import` a package apps/web
 * happens to have pulled in without adding it as apps/api's own
 * dependency, which is a real cost for one test's assertion. The libraries
 * actually CHECKED as candidates for that -- `fast-xml-parser`'s
 * `XMLValidator`, `sax` (the older, more lenient fork saxes itself
 * replaced) in strict mode, and `@xmldom/xmldom`'s `DOMParser` -- are all
 * three deliberately lenient about which Unicode code points may sit in
 * text content and accept U+FFFE, U+FFFF and a bare C0 control without
 * complaint. Python's `expat`, reached via
 * `xml.etree.ElementTree.fromstring`, also reports exactly `"not
 * well-formed (invalid token)"` for all three -- confirming the error
 * class gap A is about -- but reaching that from Node means a native
 * binding (`libxmljs2`) and a node-gyp build for one test. This file is
 * the cheaper alternative to either an undeclared transitive import or a
 * native build: it implements the ACTUAL grammar XML 1.0 section 2.2
 * defines for `Char`, written fresh from the spec rather than copied from
 * src/resumes/docx-edit.ts's own sanitiser, so a test built on this cannot
 * pass merely because the sanitiser's drop-regex and this file's regex
 * happen to agree on the same two codepoints.
 *
 * THE GRAMMAR, VERBATIM (https://www.w3.org/TR/xml/#charsets):
 *
 *   Char ::= #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD]
 *          | [#x10000-#x10FFFF]
 *
 * Note where `[#xE000-#xFFFD]` stops: #xFFFE and #xFFFF are deliberately
 * one codepoint short of it, on both ends of a two-codepoint gap -- that
 * gap IS gap A. A lone UTF-16 surrogate (#xD800-#xDFFF, unpaired) is also
 * outside every listed range, which falls out of iterating the string by
 * actual Unicode codepoint (`for...of`) rather than by UTF-16 code unit.
 *
 * NOT A GENERAL XML PARSER: no attribute-value or entity-reference syntax
 * is checked, and the tag scanner below does not handle a `>` inside a
 * quoted attribute value the way src/resumes/docx-text.ts's scanDocxTags
 * does -- fine for the invented fixtures these tests build, where no
 * attribute value ever contains one, but not something to reuse on a real
 * document. This writer only ever rewrites `<w:t>` TEXT content, never tag
 * or attribute syntax, so the character check is the axis that matters for
 * gap A; the tag-balance check is a structural sanity check that comes
 * along for free.
 *
 * KNOWN OVER-REJECTION: an XML COMMENT (`<!-- ... -->`) containing a
 * tag-like token -- e.g. `<!-- a <foo> example -->` -- is misread by the
 * naive tag scanner as a real `<foo>` open tag, since comment bodies are
 * not excluded from the scan the way a real parser excludes them.
 * Harmless for what this file actually checks: `word/document.xml` never
 * carries an XML comment (Word does not write them), so no fixture in this
 * suite exercises the gap. Worth knowing before reusing this helper on a
 * document that might have one -- it would fail confusingly rather than
 * silently passing something invalid, which is the safe direction for an
 * oracle to err in, but confusing is still a cost.
 */

/** The codepoint ranges XML 1.0's `Char` production allows. */
function isValidXmlChar(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

/** The first codepoint in `xml` that XML 1.0's `Char` production forbids. */
export function findInvalidXmlChar(xml: string): { index: number; codePoint: number } | null {
  let index = 0;
  for (const ch of xml) {
    const codePoint = ch.codePointAt(0) as number;
    if (!isValidXmlChar(codePoint)) return { index, codePoint };
    index += ch.length;
  }
  return null;
}

/**
 * Throws unless `xml` is well-formed: every character is one XML 1.0 can
 * represent, and every tag opened is closed, in order. The error message
 * echoes expat's own wording for the character case so a failing assertion
 * reads the same way a real parser's would.
 */
export function assertWellFormedXml(xml: string): void {
  const invalidChar = findInvalidXmlChar(xml);
  if (invalidChar !== null) {
    throw new Error(
      `not well-formed (invalid token): U+${invalidChar.codePoint
        .toString(16)
        .toUpperCase()
        .padStart(4, "0")} at index ${invalidChar.index}`,
    );
  }

  const stack: string[] = [];
  // Deliberately simpler than scanDocxTags: no quoted-attribute-value
  // awareness, which this helper's own header explains is fine for
  // fixtures built by these tests and not safe to reuse beyond them.
  const tagPattern = /<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>/g;
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: a stateful regex walk, same shape as docx-text.ts's own tag scanner.
  while ((match = tagPattern.exec(xml)) !== null) {
    const [, closing, name, selfClosing] = match;
    if (selfClosing === "/") continue;
    if (closing === "/") {
      const top = stack.pop();
      if (top !== name) {
        throw new Error(`mismatched close tag </${name}> (expected </${top ?? "nothing"}>)`);
      }
    } else {
      stack.push(name);
    }
  }
  if (stack.length > 0) {
    throw new Error(`unclosed tag(s) at end of document: ${stack.join(", ")}`);
  }
}
