import fs from 'fs';
import { Mina, PrivateKey, AccountUpdate, Cache, fetchAccount } from 'o1js';
import { ShieldedPoolV3, ShieldedPool100V3, DENOMINATION_10, DENOMINATION_100 } from './ShieldedPoolV3.js';

const RPC_URL = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const ARCHIVE_URL = 'https://mina-devnet-archive.aurowallet.com/graphql';

async function deployTier(tier: '10' | '100', denomination: string, cacheDir: string, outJson: string, outKey: string, feePayerKey: PrivateKey) {
  console.log(`\n=== Compiling ShieldedPoolV3 (${tier} MINA) ===`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const ContractClass = tier === '100' ? ShieldedPool100V3 : ShieldedPoolV3;
  await ContractClass.compile({ cache: Cache.FileSystem(cacheDir) });
  const zkAppKey = PrivateKey.random();
  const zkAppAddress = zkAppKey.toPublicKey();
  const zkApp = new ContractClass(zkAppAddress);
  const feePayerAddress = feePayerKey.toPublicKey();
  fs.mkdirSync('keys', { recursive: true, mode: 0o700 });
  fs.writeFileSync(outKey, JSON.stringify({ privateKey: zkAppKey.toBase58(), publicKey: zkAppAddress.toBase58() }, null, 2), { mode: 0o600 });
  await fetchAccount({ publicKey: feePayerAddress });
  const tx = await Mina.transaction({ sender: feePayerAddress, fee: 100_000_000 }, async () => {
    AccountUpdate.fundNewAccount(feePayerAddress);
    await zkApp.deploy();
  });
  await tx.prove();
  const sent = await tx.sign([feePayerKey, zkAppKey]).send();
  console.log(`Broadcast ${tier} MINA v3 tx: ${sent.hash}`);
  fs.writeFileSync(outJson, JSON.stringify({ version: 'v3', tier, denomination, zkAppAddress: zkAppAddress.toBase58(), deployTxHash: sent.hash, deployedAt: new Date().toISOString() }, null, 2));
}

async function main() {
  const arg = process.argv[2] || 'all';
  Mina.setActiveInstance(Mina.Network({ mina: RPC_URL, archive: ARCHIVE_URL }));
  const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
  const feePayerData = JSON.parse(fs.readFileSync(config.deployAliases.devnet.feepayerKeyPath, 'utf8'));
  const feePayerKey = PrivateKey.fromBase58(feePayerData.privateKey);
  if (arg === '10' || arg === 'all') await deployTier('10', DENOMINATION_10.toString(), './cache-v3-10', 'zkapp-v3-10.json', 'keys/devnet-v3-10.json', feePayerKey);
  if (arg === '100' || arg === 'all') await deployTier('100', DENOMINATION_100.toString(), './cache-v3-100', 'zkapp-v3-100.json', 'keys/devnet-v3-100.json', feePayerKey);
}
main().catch((e) => { console.error(e); process.exit(1); });
