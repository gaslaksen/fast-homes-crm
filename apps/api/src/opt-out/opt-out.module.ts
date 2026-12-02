import { Global, Module } from '@nestjs/common';
import { OptOutService } from './opt-out.service';

/**
 * Global so every place that records an opt-out can reach the one service
 * without each module importing it (and without import cycles: the service
 * needs only Prisma, which is global too).
 */
@Global()
@Module({
  providers: [OptOutService],
  exports: [OptOutService],
})
export class OptOutModule {}
