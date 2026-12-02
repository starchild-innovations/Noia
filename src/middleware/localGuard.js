// Noia has no login by default, so it must refuse requests that a web page
// could make on the user's behalf:
//  - Host check: only answer requests addressed to this computer (or to
//    hosts listed in ALLOWED_HOSTS). This defeats DNS rebinding.
//  - Origin check: refuse state-changing requests sent from another site
//    (a plain cross-site form post would otherwise start a paid run).

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function hostName(hostHeader) {
  const h = String(hostHeader || "").trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0];
}

function normalizeOrigin(o) {
  return String(o || "").trim().toLowerCase().replace(/\/+$/, "");
}

function createLocalGuard({ allowedHosts = [], allowedOrigins = [] } = {}) {
  const hosts = new Set([...LOCAL_HOSTS, ...allowedHosts.map((s) => hostName(s)).filter(Boolean)]);
  const origins = new Set(allowedOrigins.map(normalizeOrigin).filter(Boolean));

  return function localGuard(req, res, next) {
    const host = String(req.headers.host || "").toLowerCase();
    if (!hosts.has(hostName(host))) {
      return res.status(403).json({ error: "Host not allowed. Add it to ALLOWED_HOSTS to serve this app under that name." });
    }
    if (!SAFE_METHODS.has(req.method)) {
      const origin = req.headers.origin;
      const fetchSite = req.headers["sec-fetch-site"];
      let sameSite = true;
      if (origin !== undefined) {
        try {
          sameSite = new URL(origin).host.toLowerCase() === host || origins.has(normalizeOrigin(origin));
        } catch {
          sameSite = false; // includes Origin: null
        }
      } else if (fetchSite === "cross-site") {
        sameSite = false;
      }
      if (!sameSite) {
        return res.status(403).json({ error: "Cross-site request refused." });
      }
    }
    next();
  };
}

module.exports = { createLocalGuard, hostName };
