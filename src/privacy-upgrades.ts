import { computeCommitmentV3, computeNullifierV3 } from './ShieldedPoolV3.js';
import crypto from 'crypto';
import fs from 'fs';
import { Field, Poseidon } from 'o1js';

export interface EncryptedQueuePayload {
  encryptedAtRest: true;
  keyVersion?: 'v2-env' | 'v1-legacy';
  iv: string;
  tag: string;
  data: string;
}

function deriveQueueKey(feepayerPrivateKey: string, forceLegacy = false): { key: Buffer; keyVersion: 'v2-env' | 'v1-legacy' } {
  const envSecret = process.env.QUEUE_ENCRYPTION_KEY?.trim();
  if (!forceLegacy && envSecret && envSecret.length >= 16) {
    return {
      key: crypto.scryptSync(envSecret, 'mina-shielded-pool-queue-v2', 32),
      keyVersion: 'v2-env',
    };
  }
  return {
    key: crypto.scryptSync(feepayerPrivateKey, 'mina-shielded-pool-queue-v1', 32),
    keyVersion: 'v1-legacy',
  };
}

export function encryptQueueNote(
  note: { secret: string; nullifierSecret: string; [k: string]: any },
  feepayerPrivateKey: string
): EncryptedQueuePayload {
  const { key, keyVersion } = deriveQueueKey(feepayerPrivateKey, false);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(note), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encryptedAtRest: true,
    keyVersion,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

export function decryptQueueNote(
  noteOrEnc: any,
  feepayerPrivateKey: string
): { secret: string; nullifierSecret: string; [k: string]: any } {
  if (!noteOrEnc || !noteOrEnc.encryptedAtRest) {
    return noteOrEnc;
  }

  const tryDecrypt = (forceLegacy: boolean) => {
    const { key } = deriveQueueKey(feepayerPrivateKey, forceLegacy);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(noteOrEnc.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(noteOrEnc.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(noteOrEnc.data, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString('utf8'));
  };

  if (noteOrEnc.keyVersion === 'v1-legacy') {
    return tryDecrypt(true);
  }

  try {
    return tryDecrypt(false);
  } catch {
    return tryDecrypt(true);
  }
}

export function inspectNoteAgainstLedger(
  note: { secret?: string; nullifierSecret?: string; tier?: string; leafIndex?: number },
  ledgerPath: string
) {
  if (!note?.secret || !note?.nullifierSecret) {
    throw new Error('Note is missing secret or nullifierSecret');
  }

  const tier = String(note.tier || '10');
  const commitment = Poseidon.hash([
    Field(note.secret),
    Field(note.nullifierSecret),
  ]).toString();
  const nullifier = Poseidon.hash([Field(note.nullifierSecret)]).toString();

  let ledger: any = { tiers: {} };
  if (fs.existsSync(ledgerPath)) {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  }

  const tierData = ledger?.tiers?.[tier] || {
    commitments: {},
    pending: {},
    nullifiers: [],
  };

  const confirmedEntries = Object.entries(tierData.commitments || {}) as [string, string][];
  const pendingEntries = Object.entries(tierData.pending || {}) as [string, string][];

  const confirmedMatch = confirmedEntries.find(([, val]) => val === commitment);
  const pendingMatch = pendingEntries.find(([, val]) => val === commitment);

  const depositStatus = confirmedMatch
    ? 'confirmed'
    : pendingMatch
    ? 'pending'
    : 'not_found';

  const resolvedLeafIndex = confirmedMatch
    ? Number(confirmedMatch[0])
    : pendingMatch
    ? Number(pendingMatch[0])
    : note.leafIndex ?? null;

  const isSpent =
    Array.isArray(tierData.nullifiers) && tierData.nullifiers.includes(nullifier);

  return {
    tier,
    denominationMina: tier === '100' ? 100 : 10,
    commitment,
    nullifier,
    depositStatus,
    leafIndex: resolvedLeafIndex,
    anonymitySetSize: confirmedEntries.length,
    unspentAnonymitySetSize: Math.max(
      0,
      confirmedEntries.length - (Array.isArray(tierData.nullifiers) ? tierData.nullifiers.length : 0)
    ),
    spent: isSpent,
    status: isSpent ? 'spent' : depositStatus === 'confirmed' ? 'unspent' : depositStatus,
  };
}
