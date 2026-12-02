const path = require("path");
const fs = require("fs");
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");
const { config } = require("./src/config");
const { createLocalGuard } = require("./src/middleware/localGuard");
const apiRouter = require("./src/routes/api");
const { ensureBootstrap } = require("./src/storage/bootstrap");
const { logger } = require("./src/utils/logger");
const { toAppError } = require("./src/utils/errors");
const { shutdownAll } = require("./src/orchestrator/runManager");
const { requestIdMiddleware } = require("./src/middleware/requestId");

// Backstop: log a stray rejected promise instead of letting Node end the process.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { message: reason && reason.message ? reason.message : String(reason) });
});

async function start() {
  const provider = (config.llmProvider || "openai").toLowerCase();
  if (provider === "anthropic" && !config.anthropic.apiKey) {
    logger.error("ANTHROPIC_API_KEY is not set. Add it to your .env file and restart.");
    process.exit(1);
  } else if (provider !== "anthropic" && !config.openai.apiKey) {
    logger.error("OPENAI_API_KEY is not set. Add it to your .env file and restart.");
    process.exit(1);
  }

  await ensureBootstrap();

  const recovered = await apiRouter.initializeStore();
  if (recovered.length > 0) {
    logger.info(`Recovered ${recovered.length} interrupted run(s)`, { runIds: recovered });
  }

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
    // Production uses Helmet's default CSP, minus upgrade-insecure-requests unless
    // FORCE_HTTPS=true: over plain HTTP from another device it would rewrite every
    // script and style request to https and leave a blank page.
    contentSecurityPolicy: config.nodeEnv === "production"
      ? { directives: { upgradeInsecureRequests: config.forceHttps ? [] : null } }
      : false,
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

  // Stricter limit for discussion creation (expensive LLM calls)
  const discussionLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many discussions created. Please wait." },
    skip: (req) => req.path.endsWith("/stream")
  });
  app.use("/api/discussions", discussionLimiter);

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
    logger.error(appError.message, { requestId: req.id, ...(appError.details || {}) });

    const body = {
      error: appError.message,
      requestId: req.id
    };
    if (config.nodeEnv !== "production") body.details = appError.details || null;
    res.status(appError.statusCode || 500).json(body);
  });

  const server = app.listen(config.port, config.host, () => {
    logger.info(`NOIA - Scientific Agent Lab running on http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port} [${config.nodeEnv}]`);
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

start().catch((error) => {
  logger.error("Server startup failed", { message: error.message });
  process.exit(1);
});
