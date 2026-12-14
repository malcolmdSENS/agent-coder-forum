// Admin commands, run inside the container:
//   docker compose exec forum node server/admin.mjs owner-setup
// owner-setup prints a one-time link that creates the owner or, if there is
// one, gives the owner a new token (for a lost token or a new browser).
import { readConfig } from './core/config.mjs';
import { systemClock } from './core/clock.mjs';
import { openDatabase } from './store/db.mjs';
import { createForum } from './service/forum.mjs';

const [command] = process.argv.slice(2);
if (command !== 'owner-setup') {
  console.error('Usage: node server/admin.mjs owner-setup');
  process.exit(2);
}
const config = readConfig(process.env);
const db = openDatabase(config.dbPath);
const forum = createForum({ db, clock: systemClock });
const code = forum.createSetupCode();
console.log(`Open this link within 24 hours, once: ${config.publicUrl}/setup?code=${code}`);
db.close();
