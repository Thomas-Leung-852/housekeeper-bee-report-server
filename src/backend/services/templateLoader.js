import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import React from 'react';
import ReactDOMServer from 'react-dom/server';
import { transformSync } from '@babel/core';
import { loadStyle } from '../utils/loadStyle.js';
import { createRequire } from 'module';
import { getFileHash } from '../utils/fileEx.js'
import injectSourceLineAttr from '../utils/injectSourceLineAttr.js';   // ← added (Debugger: select-to-highlight)

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATE_DIR = path.join(__dirname, '../templates');

// Inline script injected only in debug mode — lets the user select text in
// the rendered report and have the DebuggerDialog scroll/highlight the
// matching source line. Uses postMessage (not direct DOM access) because the
// iframe and the dialog's parent window may be on different origins
// (frontend dev server vs. backend API, different ports).
const DEBUG_SELECTION_SCRIPT = `
<script>
(function () {
  function findLine(node) {
    while (node && node.nodeType !== 1) node = node.parentElement;
    while (node) {
      if (node.getAttribute && node.getAttribute('data-src-line')) {
        return node.getAttribute('data-src-line');
      }
      node = node.parentElement;
    }
    return null;
  }
  document.addEventListener('mouseup', function () {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    var line = findLine(sel.anchorNode);
    if (line) {
      window.parent.postMessage({ source: 'hb-debugger', type: 'select-line', line: parseInt(line, 10) }, '*');
    }
  });

  // ── Reverse direction: parent (source panel) asks us to highlight the
  //    element(s) for a clicked line. Parent → iframe only works via
  //    postMessage (not direct DOM access) because the two may be on
  //    different origins, same reason as the mouseup handler above.
  var lastHighlighted = [];
  function clearHighlights() {
    lastHighlighted.forEach(function (el) { el.classList.remove('hb-debugger-highlight'); });
    lastHighlighted = [];
  }
  var hlStyle = document.createElement('style');
  hlStyle.textContent =
    '.hb-debugger-highlight { outline: 3px solid #f59e0b !important; ' +
    'outline-offset: 2px; background-color: rgba(250, 204, 21, 0.25) !important; ' +
    'transition: outline 0.15s, background-color 0.15s; }';
  document.head.appendChild(hlStyle);

  window.addEventListener('message', function (event) {
    if (event.data && event.data.source === 'hb-debugger' && event.data.type === 'highlight-element') {
      clearHighlights();
      var els = document.querySelectorAll('[data-src-line="' + event.data.line + '"]');
      if (els.length === 0) return;
      els.forEach(function (el) { el.classList.add('hb-debugger-highlight'); });
      lastHighlighted = Array.prototype.slice.call(els);
      els[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  });
})();
</script>`;

// Load and compile JSX template
// overrideCode: optional string — if provided, skip disk read and compile this
//               instead (used by debugger draft preview)
// debugMode: when true, injects data-src-line attributes via Babel plugin
//            (used only by the Debugger's own render calls)
//
// IMPORTANT: jsxCode is compiled EXACTLY as stored on disk (or as overrideCode),
// with no textual modification beforehand. Earlier versions of this function
// spliced a `const styles = {...}` block into the JSX text before compiling,
// which shifted every line number Babel sees by however many lines that JSON
// block produced (theme-dependent, often 60+ lines) — making data-src-line
// point at the wrong line (or past the end of the file) whenever debugMode
// is used. `styles` is now supplied as a runtime parameter in executeTemplate()
// instead, so Babel's loc.start.line always matches the real file 1:1.
export async function loadTemplate(templateName, overrideCode = null, debugMode = false) {
  const templatePath = path.join(TEMPLATE_DIR, `${templateName}.jsx`);
  let jsxCode = overrideCode !== null ? overrideCode : await fs.readFile(templatePath, 'utf-8');

  //console.log(`Loading template: ${templateName}`);

  // Transpile JSX to JavaScript using Babel
  const result = transformSync(jsxCode, {
    presets: [
      ['@babel/preset-react', {
        pragma: 'React.createElement',
        pragmaFrag: 'React.Fragment'
      }]
    ],
    plugins: debugMode ? [injectSourceLineAttr] : [],   // ← added (Debugger: select-to-highlight)
    filename: `${templateName}.jsx`
  });

  return result.code;
}

// Execute compiled template in a safe context
// stylesObj: the resolved theme object, supplied as a runtime `styles`
//            parameter (see note above) instead of being spliced into source.
function executeTemplate(compiledCode, data, stylesObj) {
  const moduleExports = {};
  const module = { exports: moduleExports };

  // Create a function that executes the compiled code
  // Pass require, module, exports, data, and styles
  const executeFunction = new Function(
    'require',
    'module',
    'exports',
    //'React',
    'data',
    'styles',          // ← added: replaces the old textually-injected `const styles`
    `
    ${compiledCode}
    return module.exports;
    `
  );

  // Execute and get the component
  const Component = executeFunction(
    require,
    module,
    moduleExports,
    //React,
    data,
    stylesObj          // ← added
  );

  // Handle both default and named exports
  return Component.default || Component;
}


// Render report to full HTML
// overrideCode: optional string — draft code from debugger cache (bypasses disk read)
// debugMode: when true, compiles with data-src-line attributes and injects the
//            selection-listener script (used only by the Debugger's iframe)
export async function renderReport(templateName, cssStyle, data, overrideCode = null, debugMode = false) {
  try {

    // Resolve the theme object here (moved out of loadTemplate — see note above)
    const reportStyles = await loadStyle(cssStyle);

    // Load and compile the template (overrideCode = draft preview, null = read from disk)
    const compiledCode = await loadTemplate(templateName, overrideCode, debugMode);

    // Execute the template to get the React component
    const Component = executeTemplate(compiledCode, data, reportStyles);

    // Check if Component is valid
    if (!Component) {
      throw new Error(`Template ${templateName} did not export a component`);
    }

    // Render the component to HTML string
    // Pass data as props if the component expects it
    var html = ReactDOMServer.renderToString(
      React.createElement(Component, { data })
    );

    // create barcode. set backend api url https://ip:3801
    if (html.length > 0) {
      html = html.replaceAll('[!MY_API_SRV]', `${process.env.API_URL}`).replaceAll('[!my_api_srv]', `${process.env.API_URL}`);
      html = html.replaceAll('[!HOUSEKEEPER_BEE_APP_ORIGIN]', `${process.env.HOUSEKEEPER_BEE_API_URL}`).replaceAll('[!housekeeper_bee_origin]', `${process.env.HOUSEKEEPER_BEE_API_URL}`);
    }

    // Wrap in a complete HTML document
    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${formatTitle(templateName)} - Report</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            margin: 0;
            padding: 20px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        }
    </style>
    <script src='/js/housekeeperBee.js' ></script>
    ${debugMode ? DEBUG_SELECTION_SCRIPT : ''}
</head>
<body onload="init();" >
    ${html}
</body>
</html>
    `;
  } catch (error) {
    console.error(`Error rendering report ${templateName}:`, error);

    // Return error page
    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Error - ${templateName}</title>
    <style>
        body {
            font-family: system-ui, sans-serif;
            padding: 40px;
            background: #fee;
        }
        .error-container {
            background: white;
            padding: 30px;
            border-radius: 10px;
            border-left: 5px solid #f44;
            max-width: 800px;
            margin: 0 auto;
        }
        h1 { color: #c00; margin-bottom: 20px; }
        pre {
            background: #f5f5f5;
            padding: 15px;
            border-radius: 5px;
            overflow-x: auto;
            font-size: 0.9rem;
        }
    </style>
</head>
<body>
    <div class="error-container">
        <h1>❌ Error Rendering Report</h1>
        <p><strong>Template:</strong> ${templateName}</p>
        <p><strong>Error:</strong> ${error.message}</p>
        <pre>${error.stack}</pre>
    </div>
</body>
</html>
    `;
  }
}

// List all available templates
export async function listTemplates() {
  try {
    const files = await fs.readdir(TEMPLATE_DIR);

    // return files
    //   .filter(file => file.endsWith('.jsx'))
    //   .map(file => file.replace('.jsx', ''));

    // Filter and map to file metadata
    const templateFiles = files
      .filter(file => file.endsWith('.jsx'))
      .map(file => path.join(TEMPLATE_DIR, file)); // Get full paths for use in getFileHash

    // Wait for all hash computations (also grab mtime for sort-by-date)
    const fileData = await Promise.all(templateFiles.map(async (filePath) => {
      const [fileHash, stats] = await Promise.all([
        getFileHash(filePath),
        fs.stat(filePath),
      ]);
      return { templateName: path.basename(filePath, '.jsx'), fileHash, mtime: stats.mtime };
    }));

    return fileData;
  } catch (error) {
    console.error('Error reading templates directory:', error);
    return [];
  }
}

// Helper function to format template name to title
function formatTitle(name) {
  return name
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
