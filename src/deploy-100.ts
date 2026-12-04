import fs from 'fs';
import {
  Mina,
  PrivateKey,
  AccountUpdate,
  Cache,
  fetchAccount,
} from 'o1js';
import { ShieldedPool100 } from './ShieldedPool.js';

const RPC_URL = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const ARCHIVE_URL = 'https://api.minascan.io/archive/devnet/v1/graphql';

async function main() {
  if (fs.existsSync('zkapp-100.json')) {
    const existing = JSON.parse(fs.readFileSync('zkapp-100.json', 'utf8'));
    console.log(`zkapp-100.json already exists (${existing.zkAppAddress}). Delete it first if you want to redeploy.`);
    return;
  }

  const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
  const feePayerData = JSON.parse(
    fs.readFileSync(config.deployAliases.devnet.feepayerKeyPath, 'utf8')
  );
  const feePayerKey = PrivateKey.fromBase58(feePayerData.privateKey);
  const feePayerAddress = feePayerKey.toPublicKey();

  Mina.setActiveInstance(Mina.Network({ mina: RPC_URL, archive: ARCHIVE_URL }));

  const acct = await fetchAccount({ publicKey: feePayerAddress });
  const balanceNano = BigInt(acct.account?.balance.toString() || '0');
  console.log(`Fee-payer ${feePayerAddress.toBase58()} balance: ${Number(balanceNano) / 1e9} MINA`);

  if (balanceNano < 1_500_000_000n) {
    throw new Error(
      `Insufficient Devnet MINA on fee-payer (${feePayerAddress.toBase58()}). Top up via https://faucet.minaprotocol.com/ first.`
    );
  }

  fs.mkdirSync('./cache-100', { recursive: true });
  console.log('Compiling ShieldedPool100 circuit (~2 mins on Pi 4, cached in ./cache-100)...');
  await ShieldedPool100.compile({ cache: Cache.FileSystem('./cache-100') });

  const zkAppKey = PrivateKey.random();
  const zkAppAddress = zkAppKey.toPublicKey();
  const zkApp = new ShieldedPool100(zkAppAddress);

  console.log(`Deploying ShieldedPool100 to ${zkAppAddress.toBase58()}...`);
  const tx = await Mina.transaction(
    { sender: feePayerAddress, fee: 100_000_000 },
    async () => {
      AccountUpdate.fundNewAccount(feePayerAddress);
      await zkApp.deploy();
    }
  );
  await tx.prove();
  tx.sign([feePayerKey, zkAppKey]);

  const sent = await tx.send();
  console.log(`Deployment tx hash: ${sent.hash}`);

  fs.mkdirSync('keys', { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    'keys/devnet-100.json',
    JSON.stringify(
      {
        privateKey: zkAppKey.toBase58(),
        publicKey: zkAppAddress.toBase58(),
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    'zkapp-100.json',
    JSON.stringify(
      {
        tier: '100',
        denomination: '100000000000',
        zkAppAddress: zkAppAddress.toBase58(),
        deployTxHash: sent.hash,
      },
      null,
      2
    )
  );

  console.log('Saved private key to keys/devnet-100.json and public address to zkapp-100.json.');
  console.log('Wait ~3 minutes for Devnet block confirmation before making your first 100 MINA deposit.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
