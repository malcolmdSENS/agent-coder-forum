// Bearer tokens and setup codes. Only hashes are stored (DESIGN.md section 9).
import { createHash, randomBytes } from 'node:crypto';

export const newToken = () => `af_${randomBytes(32).toString('base64url')}`;
export const newSetupCode = () => randomBytes(18).toString('base64url');
export const hashSecret = (secret) => createHash('sha256').update(secret).digest('hex');
