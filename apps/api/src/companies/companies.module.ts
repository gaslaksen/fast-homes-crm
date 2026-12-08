import { Global, Module } from '@nestjs/common';
import { BrandsService } from './brands.service';
import { CompaniesController } from './companies.controller';
import { CompaniesService } from './companies.service';

/**
 * The companies (brands) in an account and who can see them. Screens say
 * Company; the tables keep the name brands.
 */
@Global()
@Module({
  controllers: [CompaniesController],
  providers: [CompaniesService, BrandsService],
  exports: [CompaniesService, BrandsService],
})
export class CompaniesModule {}
