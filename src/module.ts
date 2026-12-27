// oxlint-disable typescript/no-extraneous-class -- module classes are containers
import {
  Module,
  inject,
  token,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type Token,
} from "@usevibejs/server";
import { Jobs, type JobsOptions } from "./jobs.ts";

/** Inject this to enqueue work and register handlers. */
export const JOBS: Token<Jobs> = token<Jobs>("JOBS");

class JobsRunner implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly jobs = inject(JOBS);
  private stop!: () => Promise<void>;

  async onApplicationBootstrap(): Promise<void> {
    this.stop = await this.jobs.start();
  }

  /** Runs before any `onApplicationShutdown`, where modules close what a running job still uses. */
  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }
}

/**
 * Runs the worker for the life of the server. Cron stops when the server stops.
 * The job body stays in the application.
 */
@Module({})
export class JobsModule {
  static readonly requiresForRoot = true;

  /** A function runs when the server starts, so it can read the environment and `inject()`. */
  static forRoot(options: JobsOptions | (() => JobsOptions)): DynamicModule {
    return {
      module: JobsModule,
      global: true,
      providers: [
        JobsRunner,
        {
          provide: JOBS,
          useFactory: () => new Jobs(typeof options === "function" ? options() : options),
        },
      ],
      exports: [JOBS],
    };
  }
}
