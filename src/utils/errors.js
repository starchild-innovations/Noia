class AppError extends Error {
  constructor(message, statusCode = 500, details = null) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

function toAppError(error, fallbackMessage = "Unexpected error") {
  if (error instanceof AppError) {
    return error;
  }

  const clientError = toClientError(error);
  if (clientError) return clientError;

  return new AppError(fallbackMessage, 500, {
    originalMessage: error && error.message ? error.message : String(error)
  });
}

/**
 * Mistakes in the request itself, raised by the JSON body reader and the upload
 * handler before a route runs. They are the caller's to fix, so they get a 400
 * or 413 and a plain message instead of a 500 "Unexpected error".
 * Returns null for anything else.
 */
function toClientError(error) {
  if (!error) return null;
  if (error.type === "entity.parse.failed") {
    return new AppError("The request body is not valid JSON.", 400);
  }
  if (error.type === "entity.too.large") {
    return new AppError("The request is too large. The limit is 2 MB.", 413);
  }
  if (error.name === "MulterError") {
    if (error.code === "LIMIT_FILE_SIZE") {
      return new AppError("The file is too large. The limit is 10 MB.", 413);
    }
    return new AppError(`The upload was not accepted: ${error.message}.`, 400);
  }
  return null;
}

module.exports = { AppError, toAppError, toClientError };
