/**
 * Set up a customer's own copy of Dealcore, once, against its new database.
 *
 * Creates the account, the owner's login, the company (Settings > Companies),
 * the pipelines it runs, its phone numbers and the compliance defaults, then
 * prints the Railway variables to set. See README.md in this folder for the
 * whole checklist.
 *
 *   cd apps/api
 *   DATABASE_URL="<the customer's Postgres URL>" npx ts-node scripts/customer-setup/setup.ts customer.json --dry-run
 *   DATABASE_URL="<the customer's Postgres URL>" npx ts-node scripts/customer-setup/setup.ts customer.json
 *
 * It refuses to touch a database that already has an account or a lead in
 * it, which is what keeps it off your own production database.
 */
import { readFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { CustomerFile, planSetup } from '../../src/customer-setup/customer-setup.util';

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const dryRun = args.includes('--dry-run');
  if (!file) throw new Error('Usage: setup.ts <customer.json> [--dry-run]');
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to the customer\'s new database first.');

  const input = JSON.parse(readFileSync(file, 'utf8')) as CustomerFile;
  const plan = planSetup(input);
  const host = (() => {
    try {
      return new URL(process.env.DATABASE_URL!).host;
    } catch {
      return 'unknown host';
    }
  })();

  console.log(`\nCustomer: ${plan.orgName}  (database on ${host})`);
  console.log(`Company key: ${plan.brandKey}`);
  console.log(`Pipelines: ${plan.modules.join(', ')}`);
  console.log(`County feeds: ${plan.counties.join(', ') || 'none'}`);
  console.log(`Phone numbers: ${plan.phoneNumbers.map((p) => `${p.number}${p.isDefault ? ' (default)' : ''}`).join(', ') || 'none yet'}`);
  console.log(`Owner: ${input.owner.firstName} ${input.owner.lastName} <${input.owner.email}>, seats ${plan.seats}`);

  const prisma = new PrismaClient();
  try {
    // A fresh copy is empty. Anything here means the wrong DATABASE_URL.
    const [orgs, leads, users] = await Promise.all([prisma.organization.count(), prisma.lead.count(), prisma.user.count()]);
    if (orgs || leads || users) {
      throw new Error(
        `Refusing: this database already has ${orgs} account(s), ${users} user(s) and ${leads} lead(s). ` +
          'Customer setup only runs against a brand-new, migrated database. Check DATABASE_URL.',
      );
    }
    if (dryRun) {
      console.log('\nDry run: the database is empty and the file is valid. Nothing was written.');
      return;
    }

    const c = input.company;
    const result = await prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: { name: plan.orgName, slug: plan.orgSlug, plan: 'PRO', maxUsers: plan.seats },
      });
      const brand = await tx.brand.create({
        data: {
          organizationId: org.id,
          key: plan.brandKey,
          legalName: c.legalName.trim(),
          shortName: c.shortName?.trim() || null,
          phone: c.phone || null,
          phoneE164: c.phone ? `+1${c.phone.replace(/\D/g, '').slice(-10)}` : null,
          website: c.website || null,
          websiteUrl: c.websiteUrl || null,
          address: c.address || null,
          signOff: true,
          emailDomain: c.emailDomain || null,
          emailFromAddress: c.emailFromAddress || null,
          emailFromName: c.emailFromName || null,
          filingUrl: c.filingUrl || null,
          onePagerUrl: c.onePagerUrl || null,
          aiPersonaName: c.aiPersonaName || null,
          senderIdText: c.senderIdText || c.legalName.trim(),
        },
      });
      for (const module of plan.modules) {
        await tx.brandModule.create({ data: { organizationId: org.id, brandId: brand.id, module } });
      }
      const owner = await tx.user.create({
        data: {
          email: input.owner.email.toLowerCase().trim(),
          password: await bcrypt.hash(input.owner.tempPassword, 10),
          firstName: input.owner.firstName.trim(),
          lastName: (input.owner.lastName || '').trim(),
          role: 'ADMIN',
          organizationId: org.id,
          // The team digest is off on a customer copy until they ask for it.
          digestEnabled: false,
          brands: { create: [{ brandId: brand.id }] },
        },
      });
      for (const [i, p] of plan.phoneNumbers.entries()) {
        await tx.phoneNumber.create({
          data: { number: p.number, label: p.label, isDefault: p.isDefault, sortOrder: i, brandId: brand.id },
        });
      }
      // The compliance footer row, named for the customer rather than the
      // Quick Cash defaults the table was created with.
      await tx.messagingCompliance.upsert({
        where: { id: 'default' },
        update: { senderIdText: brand.senderIdText!, senderIdTextDigDeeper: brand.senderIdText! },
        create: { id: 'default', senderIdText: brand.senderIdText!, senderIdTextDigDeeper: brand.senderIdText! },
      });
      return { org, brand, owner };
    });

    console.log('\nDone. Set these on the customer\'s Railway API service, then redeploy:\n');
    console.log(`  SURPLUS_DEFAULT_ORG_ID="${result.org.id}"`);
    console.log(`  FORECLOSURE_DEFAULT_ORG_ID="${result.org.id}"`);
    console.log(`  SURPLUS_FEED_COUNTIES="${plan.feedVariable}"`);
    console.log(`\nThe owner signs in at the customer's web address as ${result.owner.email} with the temporary password,`);
    console.log('and should change it at once (Team > Change Password). Then run check.ts.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`\n${err.message}\n`);
  process.exit(1);
});
