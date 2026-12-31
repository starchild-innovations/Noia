const path = require("path");
const fs = require("fs");
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");
const { config } = require("./src/config");
const { createLocalGuard } = require("./src/middleware/localGuard");
const apiRouter = loadApiRouter();
const { ensureBootstrap } = require("./src/storage/bootstrap");
const { logger } = require("./src/utils/logger");
const { toAppError } = require("./src/utils/errors");
const { shutdownAll } = require("./src/orchestrator/runManager");
const { requestIdMiddleware } = require("./src/middleware/requestId");
const { retiredModelWarning } = require("./src/services/retiredModels");
const { oldPageWarning } = require("./src/utils/pageBuild");

// Loading the routes opens the storage. A missing SQLite driver, or a database that
// cannot be opened, is explained in one line instead of a stack trace.
function loadApiRouter() {
  try {
    return require("./src/routes/api");
  } catch (error) {
    if (!["SQLITE_DRIVER_MISSING", "SQLITE_NOT_OPENED"].includes(error.code) || require.main !== module) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

// The stricter limit is for starting paid work: a new discussion, or a branch
// of one. Cancelling, answering a pause, reading and streaming do not count.
function countsAsDiscussionStart(req) {
  if (req.method !== "POST") return false;
  const urlPath = String(req.path || "").replace(/\/+$/, "");
  return urlPath === "/api/discussions" || /^\/api\/runs\/[^/]+\/branch$/.test(urlPath);
}

// One plain line for the usual start-up failures, instead of a stack trace.
function describeListenError(error, { host, port }) {
  if (error && error.code === "EADDRINUSE") {
    return `Port ${port} is already in use on ${host}. Stop the other program, or set PORT in .env to a free port, then start Noia again.`;
  }
  if (error && error.code === "EACCES") {
    return `Noia is not allowed to listen on port ${port}. Set PORT in .env to a port above 1024.`;
  }
  if (error && error.code === "EADDRNOTAVAIL") {
    return `The address ${host} (HOST) is not available on this computer. Use 127.0.0.1, or this computer's own network address.`;
  }
  return `The server could not start listening on ${host}:${port}: ${error && error.message ? error.message : String(error)}`;
}

function createApp() {
  const app = express();

  // ── Request ID ──
  app.use(requestIdMiddleware());

  // ── Local guard: right host, no cross-site writes ──
  const splitList = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
  // A specific HOST address is also a name Noia answers to; 0.0.0.0 is not.
  const bindHost = ["0.0.0.0", "::"].includes(config.host) ? [] : [config.host];
  app.use(createLocalGuard({ allowedHosts: [...bindHost, ...splitList(config.allowedHosts)], allowedOrigins: splitList(config.corsOrigin) }));

  // ── Security headers ──
  app.use(helmet({
    // Helmet's default Content-Security-Policy, in every mode: scripts and images
    // only from Noia itself, no inline script. It backs up the cleaning of model
    // output in the page. upgrade-insecure-requests is left out unless
    // FORCE_HTTPS=true: over plain HTTP from another device it would rewrite every
    // script and style request to https and leave a blank page.
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: config.forceHttps ? [] : null } },
    crossOriginEmbedderPolicy: false
  }));

  // ── CORS ──
  // No cross-origin access unless CORS_ORIGIN lists sites. Noia's own page and
  // the Vite dev proxy are same-origin and need none.
  const corsOptions = {
    origin: config.corsOrigin ? config.corsOrigin.split(",").map((s) => s.trim()) : false,
    credentials: true
  };
  app.use(cors(corsOptions));

  // ── Rate limiting ──
  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests. Please try again later." },
    skip: (req) => req.path === "/api/health" || req.path.endsWith("/stream")
  });
  app.use("/api", apiLimiter);

  // Stricter limit for starting discussions (expensive LLM calls)
  const discussionLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many discussions started. Please wait a minute." },
    skip: (req) => !countsAsDiscussionStart(req)
  });
  app.use(discussionLimiter);

  // ── Request logging ──
  morgan.token("req-id", (req) => req.id || "-");
  const morganStream = { write: (msg) => logger.info(msg.trimEnd()) };
  app.use(morgan(
    config.nodeEnv === "production"
      ? ":req-id :remote-addr :method :url :status :res[content-length] - :response-time ms"
      : ":req-id :method :url :status :response-time ms",
    { stream: morganStream, skip: (_req, res) => res.statusCode < 400 && config.nodeEnv === "production" }
  ));

  app.use(express.json({ limit: "2mb" }));

  app.use("/api", apiRouter);

  const distDir = path.join(__dirname, "dist");
  const publicDir = path.join(__dirname, "public");
  const staticDir = fs.existsSync(distDir) ? distDir : publicDir;

  app.use(express.static(staticDir));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(staticDir, "index.html"));
  });

  app.use((error, req, res, _next) => {
    const appError = toAppError(error);
    const status = appError.statusCode || 500;
    const logDetails = { requestId: req.id, ...(appError.details || {}) };
    if (status >= 500) logger.error(appError.message, logDetails);
    else logger.warn(appError.message, logDetails);

    const body = {
      error: appError.message,
      requestId: req.id
    };
    if (config.nodeEnv !== "production") body.details = appError.details || null;
    res.status(status).json(body);
  });

  return app;
}

async function start() {
  const provider = (config.llmProvider || "openai").toLowerCase();
  if (provider === "anthropic" && !config.anthropic.apiKey) {
    logger.error("ANTHROPIC_API_KEY is not set. Add it to your .env file and restart.");
    process.exit(1);
  } else if (provider !== "anthropic" && !config.openai.apiKey) {
    logger.error("OPENAI_API_KEY is not set. Add it to your .env file and restart.");
    process.exit(1);
  }

  // A .env copied from an earlier version names a model that OpenAI is shutting down.
  const modelWarning = provider === "anthropic" ? null : retiredModelWarning(config.openai.model);
  if (modelWarning) logger.warn(modelWarning);

  const pageWarning = oldPageWarning(__dirname);
  if (pageWarning) logger.warn(pageWarning);

  await ensureBootstrap();

  const recovered = await apiRouter.initializeStore();
  if (recovered.length > 0) {
    logger.info(`Recovered ${recovered.length} interrupted run(s)`, { runIds: recovered });
  }

  const app = createApp();

  const server = app.listen(config.port, config.host, () => {
    logger.info(`NOIA - Scientific Agent Lab running on http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port} [${config.nodeEnv}]`);
  });

  // A busy port (or a bad HOST) arrives here, not as a rejected promise.
  server.on("error", (error) => {
    logger.error(describeListenError(error, { host: config.host, port: config.port }));
    try { apiRouter.shutdownStore(); } catch { /* best effort */ }
    process.exit(1);
  });

  function gracefulShutdown(signal) {
    logger.info(`${signal} received — shutting down gracefully`);
    shutdownAll();
    try { apiRouter.shutdownStore(); } catch { /* best effort */ }
    server.close(() => {
      logger.info("Server closed");
      process.exit(0);
    });
    setTimeout(() => {
      logger.warn("Forced shutdown after timeout");
      process.exit(1);
    }, 10000);
  }

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}

if (require.main === module) {
  // Backstop: log a stray rejected promise instead of letting Node end the process.
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled promise rejection", { message: reason && reason.message ? reason.message : String(reason) });
  });

  start().catch((error) => {
    logger.error("Server startup failed", { message: error.message });
    process.exit(1);
  });
}

module.exports = { createApp, countsAsDiscussionStart, describeListenError };
