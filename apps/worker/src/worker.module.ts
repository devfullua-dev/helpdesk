import { Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Handlers } from './handlers';
import { Processors } from './processors';
import { configFromEnv, Runtime } from './runtime';
import { Reconciler } from './reconciler';
import { Sweeper } from './sweeper';

const RUNTIME = 'RUNTIME';

/** Starts the BullMQ processors, the DB sweeper and the timer reconciler; closes them on SIGTERM. */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly handlers: Handlers;
  private readonly processors: Processors;
  private readonly sweeper: Sweeper;
  private readonly reconciler: Reconciler;

  constructor(@Inject(RUNTIME) private readonly rt: Runtime) {
    this.handlers = new Handlers(rt);
    this.processors = new Processors(rt, this.handlers);
    this.sweeper = new Sweeper(rt, this.handlers);
    this.reconciler = new Reconciler(rt);
  }

  onApplicationBootstrap(): void {
    this.processors.start();
    this.sweeper.start();
    this.reconciler.start();
  }

  async onApplicationShutdown(): Promise<void> {
    this.reconciler.stop();
    await this.sweeper.stop();
    await this.processors.close();
    await this.rt.close();
  }
}

@Module({
  providers: [{ provide: RUNTIME, useFactory: () => new Runtime(configFromEnv()) }, WorkerService],
})
export class WorkerModule {}
