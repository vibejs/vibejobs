# Error codes

These codes belong to `@usevibejs/jobs`. The `VIBE` codes belong to vibe.js. An error that stops the start of the app is the `cause` of the error that vibe.js prints.

## `JOBS_INVALID`

An option or a value of a job is missing or wrong. The message says which one.

- `driver` is `memoryDriver()` or `sqlDriver(query)`.
- `intervalMs` is a whole number of milliseconds, at least 1. `baseDelayMs` is one too, and may be 0.
- A job needs a name. `maxAttempts` is a whole number, at least 1, and `runAt` is a time in milliseconds.
- Leave `idempotencyKey` out instead of passing an empty string.

## `JOBS_INVALID_CRON`

The cron expression is not valid. It has five fields in UTC: minute, hour, day, month and weekday.

- Write five fields, for example `0 3 * * *` for 03:00 UTC on every day.
- Keep each number in the range of its field. The message names the value that is outside.

## `JOBS_INVALID_PAYLOAD`

The payload of a job is not JSON. The job was not stored.

- Pass plain objects, lists, strings, numbers, booleans or `null`.
- Pass an ID instead of an object with methods, and load the object in the handler.

## `JOBS_HANDLER_MISSING`

A job has no handler in this process. `onError` gets this error at each attempt, and the job is dead after the last one.

- Register the handler with `jobs.handle(name, handler)` in the constructor of a provider, so that it exists before the worker starts.
- Compare the names in `handle()`, `enqueue()` and `schedule()`.
- Deploy the handler before the code that enqueues a new kind of job.

## `JOBS_WORKER_LOST`

The worker of a job stopped during the last attempt. The job is dead and does not run again.

- Look in the logs of the server for a crash or a stop at that time.
- Check how far the job came, and enqueue it again if its work is not done.
- Give the job more attempts with `maxAttempts` when its handler is safe to repeat.

## `JOBS_QUERY_FAILED`

A query of the job storage failed, or a row cannot be read. The `cause` is the error of the database.

- The function of `sqlDriver()` runs the statement with its parameters and returns the rows as objects.
- For SQLite, write the parameters `$1` as `?1`.
- The user of the database needs the right to create the table of the jobs.
- Do not change the rows of that table by hand.
