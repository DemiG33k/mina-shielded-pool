import crypto from 'crypto';
import fs from 'fs';
import { Field, Poseidon } from 'o1js';

export interface EncryptedQueuePayload {
  encryptedAtRest: true;
  iv: string;
  tag: string;
  data: string;
}

const MAX_RELAYER_FEE_NANOMINA = 1_200_000_000n; // 1.2 MINA circuit cap

function deriveQueueKey(_unused?: string): Buffer {
  return (() => {
    const raw = process.env.QUEUE_ENCRYPTION_KEY?.trim();
    if (!raw) throw new Error('QUEUE_ENCRYPTION_KEY environment variable is not set');
    return /^[0-9a-fA-F]{64}$/.test(raw)
      ? Buffer.from(raw, 'hex')
      : crypto.scryptSync(raw, 'mina-shielded-pool-queue-v2', 32);
  })();
}

export function encryptQueueNote(
  note: { secret: string; nullifierSecret: string; [k: string]: any },
  _feepayerPrivateKey?: string
): EncryptedQueuePayload {
  const key = deriveQueueKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(note), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encryptedAtRest: true,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

export function decryptQueueNote(
  noteOrEnc: any,
  _feepayerPrivateKey?: string
): { secret: string; nullifierSecret: string; [k: string]: any } {
  if (!noteOrEnc || !noteOrEnc.encryptedAtRest) {
    return noteOrEnc;
  }
  const key = deriveQueueKey();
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
}

export function resolveRelayerFeeNanomina(
  isNewRecipient: boolean,
  config: Record<string, any>
): bigint {
  const newFeeMina =
    typeof config.newAccountFeeMina === 'number' ? config.newAccountFeeMina : 1.2;
  const existingFeeMina =
    typeof config.existingAccountFeeMina === 'number'
      ? config.existingAccountFeeMina
      : 0.2;

  const selectedMina = isNewRecipient ? newFeeMina : existingFeeMina;
  const clampedMina = Math.max(0, Math.min(1.2, selectedMina));
  const nanomina = BigInt(Math.round(clampedMina * 1_000_000_000));
  return nanomina > MAX_RELAYER_FEE_NANOMINA ? MAX_RELAYER_FEE_NANOMINA : nanomina;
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
    spent: isSpent,
    status: isSpent ? 'spent' : depositStatus === 'confirmed' ? 'unspent' : depositStatus,
  };
}

