import { Global, Module } from '@nestjs/common';
import { SendHoursService } from './send-hours.service';

/** Global, like the opt-out: every automated sender checks it. */
@Global()
@Module({
  providers: [SendHoursService],
  exports: [SendHoursService],
})
export class SendHoursModule {}
