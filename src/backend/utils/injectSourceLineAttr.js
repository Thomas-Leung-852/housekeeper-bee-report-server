// Babel plugin: stamps a `data-src-line` attribute onto every JSX element,
// carrying the element's real line number from the original source file.
// Only attached to the Babel transform when debugMode is true (see templateLoader.js).
//
// Must run as a `plugin` (not a preset) so it executes before
// @babel/preset-react lowers JSX into createElement calls — otherwise the
// JSXOpeningElement nodes no longer exist to visit.

export default function injectSourceLineAttr({ types: t }) {
  return {
    name: 'inject-src-line-attr',
    visitor: {
      JSXOpeningElement(path) {
        const line = path.node.loc?.start?.line;
        if (!line) return;

        // Skip if this element already has one (e.g. re-compiled draft code)
        const already = path.node.attributes.some(
          (attr) =>
            t.isJSXAttribute(attr) &&
            attr.name &&
            attr.name.name === 'data-src-line'
        );
        if (already) return;

        const attr = t.jsxAttribute(
          t.jsxIdentifier('data-src-line'),
          t.stringLiteral(String(line))
        );

        path.node.attributes.push(attr);
      },
    },
  };
}
