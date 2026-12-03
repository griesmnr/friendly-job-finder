import { buildApp } from "./app.js";

const app = buildApp();
const port = Number(process.env.PORT ?? 3000);

app
  .listen({ port, host: "0.0.0.0" })
  .then(() => {
    app.log.info(`friendly-job-finder api listening on :${port}`);
  })
  .catch((err) => {
    // Logged both ways on purpose: app.log.error is the normal path, but if
    // listen() fails before the logger transport is ready (or logging is
    // ever disabled upstream), console.error guarantees the failure is still
    // visible on stderr instead of exiting silently.
    app.log.error(err);
    console.error(err);
    process.exit(1);
  });
