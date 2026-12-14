import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Handlers } from './handlers';
import { Processors } from './processors';
import { configFromEnv, Runtime } from './runtime';
import { Sweeper } from './sweeper';

const RUNTIME = 'RUNTIME';

/** Starts the BullMQ processors and the DB sweeper; closes them on SIGTERM. */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly handlers: Handlers;
  private readonly processors: Processors;
  private readonly sweeper: Sweeper;

  constructor(@Inject(RUNTIME) private readonly rt: Runtime) {
    this.handlers = new Handlers(rt);
    this.processors = new Processors(rt, this.handlers);
    this.sweeper = new Sweeper(rt, this.handlers);
  }

  onApplicationBootstrap(): void {
    this.processors.start();
    this.sweeper.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.sweeper.stop();
    await this.processors.close();
    await this.rt.close();
  }
}

@Module({
  providers: [{ provide: RUNTIME, useFactory: () => new Runtime(configFromEnv()) }, WorkerService],
})
export class WorkerModule {}
