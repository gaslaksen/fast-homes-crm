import { Global, Module } from '@nestjs/common';
import { TextReachService } from './text-reach.service';

/** Global, like send hours: every automated text checks it. */
@Global()
@Module({
  providers: [TextReachService],
  exports: [TextReachService],
})
export class TextReachModule {}
