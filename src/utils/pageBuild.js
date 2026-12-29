const fs = require("fs");
const path = require("path");

/**
 * One plain line when the built page in dist/ is from another version of Noia than
 * the server, or null. The server runs from source but the page does not, so after
 * an update without `npm run build` the old page would show the new server's replies.
 */
function oldPageWarning(rootDir) {
  const distDir = path.join(rootDir, "dist");
  if (!fs.existsSync(distDir)) return null; // nothing built: the plain page in public/ is served
  const { version } = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  let built = null;
  try {
    built = JSON.parse(fs.readFileSync(path.join(distDir, "build-info.json"), "utf8")).version;
  } catch { /* built before v0.1.24, which did not record it */ }
  if (built === version) return null;
  return `The web page was built from ${built ? `version ${built}` : "an earlier version"}, but this is Noia ${version}. Run "npm run build", then start Noia again.`;
}

module.exports = { oldPageWarning };
