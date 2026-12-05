/**
 * Registers every job handler for the worker. Each domain that owns a job type adds
 * `import "../<domain>/jobs";` here, where that module calls `defineJob` at module scope. The
 * worker imports this file, so a process that drains has every handler even if no request has
 * touched the domain yet; a type missing here fails visibly on drain (`last_error`).
 */
import "../usage/pricing";
import "../notifications/jobs";
import "../telemetry/gc";
import "../telemetry/export";
