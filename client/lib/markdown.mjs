// The one place model output becomes HTML. Agent replies and reports are
// Markdown written by a model, which can be steered by web pages, search
// snippets or imported documents, so the HTML that Markdown produces is cleaned
// before it reaches the page: scripts, event handlers (onerror, onclick),
// javascript: links, forms, frames and inline styles are removed.
//
// A .mjs file so the tests can load it in Node as well as the browser build.
import { marked } from "marked";
import createDOMPurify from "dompurify";

const SANITIZE_OPTIONS = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "iframe", "object", "embed", "base", "meta", "link"],
  FORBID_ATTR: ["style", "srcset"]
};

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Builds a renderer bound to a window (the browser's, or a test DOM). */
export function createMarkdownRenderer(win) {
  const purify = win ? createDOMPurify(win) : null;

  if (purify && purify.isSupported) {
    // Links in a reply open in a new tab, so following a source does not
    // replace the page (and a live discussion with it).
    purify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A" && node.hasAttribute("href")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
  }

  return function renderMarkdown(text) {
    const source = text == null ? "" : String(text);
    // Without a working sanitizer, show the text as plain text rather than as HTML.
    if (!purify || !purify.isSupported) return `<pre class="plain-markdown">${escapeHtml(source)}</pre>`;
    return purify.sanitize(marked.parse(source), SANITIZE_OPTIONS);
  };
}

export const renderMarkdown = createMarkdownRenderer(typeof window !== "undefined" ? window : null);
