// Express 4 does not catch a rejected promise from an async route handler, and
// on Node 22+ an unhandled rejection ends the process. Wrap async handlers so
// any error (including a thrown ownership check) goes to the error middleware.
function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => handler(req, res, next))
      .catch(next);
  };
}

module.exports = { asyncRoute };
