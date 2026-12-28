# Vibe Jobs

**Background jobs for vibe.js. Memory and SQL drivers, retries, and cron.**

> **Experimental.** For now this library only gets security fixes, fixes for data loss, and support for new vibe.js versions.

The package name is `@usevibejs/jobs`.

## Install

> **Not on npm yet.** The first version comes with vibe.js 0.2, and the commands below work from then on.

```bash
pnpm add @usevibejs/jobs @usevibejs/server
```

## Quick start

`enqueue`, a worker, an idempotency key, and retries. Drivers are memory and SQL. The SQL driver takes a query function. It does not import `@usevibejs/db`. Cron is tied to the server: it stops when the application shuts down. The job function stays in the application.

```ts
import { JobsModule, memoryDriver, sqlDriver } from "@usevibejs/jobs";

JobsModule.forRoot({ driver: memoryDriver() });
// A function runs when the server starts, and can read the environment or inject().
JobsModule.forRoot(() => ({ driver: sqlDriver(inject(Database).query) }));
sqlDriver(async (statement, params = []) => {
  const result = await client.query(statement, [...params]);
  return result.rows;
});
```

The SQL driver works with PostgreSQL and SQLite. SQLite writes the parameter `$1` as `?1`:

```ts
sqlDriver(async (statement, params = []) =>
  database.prepare(statement.replaceAll("$", "?")).all(...(params as SQLInputValue[])),
);
```

The driver creates its table and tries a claim when the server starts. The server does not start when the database cannot do this.

## When a job runs again

- A job can run more than once, so a handler must be safe to repeat. Set `maxAttempts: 1` for a job that must never run twice.
- When the server shuts down, it waits for the running job and starts no other.
- A worker holds a running job for one minute at a time. When its process dies, another worker takes the job after that minute, and the lost run counts as an attempt. The clocks of the servers must agree to a few seconds.
- `onError` gets the error of every failed attempt, also when a job has no handler. Without `onError`, the errors go to `console.error`. After the last attempt the job stays in storage with the status `dead`.
- An idempotency key belongs to one job name. Two names can use the same key.
- A schedule enqueues one job for each minute that matches, however many servers have it. Minutes that a server could not check, because the database was down or the process was blocked, give one job afterwards. Minutes when no server runs are not made up.

## Error codes

See [docs/errors.md](docs/errors.md).

## Local development

```bash
pnpm install
pnpm check
```

`pnpm check` formats, lints, typechecks, and runs tests at 100% per-file coverage.

## Releases

Releases use changesets. A maintainer runs the Release workflow from main. Only the first version is published by hand, because npm accepts a trusted publisher only for a package that exists.

## License

MIT. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
