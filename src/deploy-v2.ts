import fs from 'fs';
import { Mina, PrivateKey, AccountUpdate, fetchAccount } from 'o1js';
import { ShieldedPool } from './ShieldedPool.js';

const ENDPOINTS = [
  'https://devnet-plain-1.gcp.o1test.net/graphql',
  'https://mina-devnet-graphql.aurowallet.com/graphql',
  'https://api.minascan.io/node/devnet/v1/graphql',
];

async function main() {
  const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
  const devnetCfg = config.deployAliases.devnet;
  const feePayerKeyData = JSON.parse(
    fs.readFileSync(devnetCfg.feepayerKeyPath, 'utf8')
  );
  const feePayerKey = PrivateKey.fromBase58(feePayerKeyData.privateKey);
  const feePayer = feePayerKey.toPublicKey();

  fs.mkdirSync('keys', { recursive: true, mode: 0o700 });
  let zkAppKey: PrivateKey;
  if (fs.existsSync('keys/devnet-v2.json')) {
    const saved = JSON.parse(fs.readFileSync('keys/devnet-v2.json', 'utf8'));
    zkAppKey = PrivateKey.fromBase58(saved.privateKey);
  } else {
    zkAppKey = PrivateKey.random();
    fs.writeFileSync(
      'keys/devnet-v2.json',
      JSON.stringify(
        {
          privateKey: zkAppKey.toBase58(),
          publicKey: zkAppKey.toPublicKey().toBase58(),
        },
        null,
        2
      )
    );
  }
  const zkAppAddress = zkAppKey.toPublicKey();

  // Find a responsive Devnet RPC node and fetch the fee payer account
  let workingRpc = '';
  let lastError = '';
  for (const url of ENDPOINTS) {
    console.log(`Checking fee payer on ${url} ...`);
    Mina.setActiveInstance(
      Mina.Network({
        mina: url,
        archive: 'https://devnet-archive-node-api.gcp.o1test.net',
      })
    );
    const res = await fetchAccount({ publicKey: feePayer });
    if (!res.error) {
      workingRpc = url;
      console.log(
        `Found fee payer! Balance: ${(Number(res.account.balance.toString()) / 1e9).toFixed(2)} MINA`
      );
      break;
    }
    lastError = res.error.statusText || JSON.stringify(res.error);
    console.log(`  Node response: ${lastError}`);
  }

  if (!workingRpc) {
    throw new Error(
      `Could not load ${feePayer.toBase58()} on Devnet (${lastError}). ` +
        `If Devnet recently reset, claim test MINA at https://faucet.minaprotocol.com and retry.`
    );
  }

  const zkAcct = await fetchAccount({ publicKey: zkAppAddress });
  const isNew = Boolean(zkAcct.error);

  console.log('Compiling ShieldedPool v2...');
  await ShieldedPool.compile();

  const zkApp = new ShieldedPool(zkAppAddress);
  console.log('Proving deployment...');
  const tx = await Mina.transaction(
    { sender: feePayer, fee: 100000000 },
    async () => {
      if (isNew) AccountUpdate.fundNewAccount(feePayer);
      await zkApp.deploy();
    }
  );
  await tx.prove();
  tx.sign([feePayerKey, zkAppKey]);

  const txJson = tx.toJSON();
  const query = `mutation ($input: SendZkappInput!) {
    sendZkapp(input: $input) { zkapp { hash } }
  }`;

  for (const url of [workingRpc, ...ENDPOINTS.filter((u) => u !== workingRpc)]) {
    console.log(`Broadcasting to ${url} ...`);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          variables: { input: { zkappCommand: JSON.parse(txJson) } },
        }),
      });
      const text = await res.text();
      if (!res.ok || text.trim().startsWith('<')) continue;
      const json = JSON.parse(text);
      if (json.errors) {
        console.log('  GraphQL error:', JSON.stringify(json.errors));
        continue;
      }
      const hash = json.data.sendZkapp.zkapp.hash;
      fs.writeFileSync(
        'zkapp-v2.json',
        JSON.stringify(
          { zkAppAddress: zkAppAddress.toBase58(), deployTxHash: hash },
          null,
          2
        )
      );
      console.log('Deployed ShieldedPool v2 to:', zkAppAddress.toBase58());
      console.log(`Track on Minascan: https://minascan.io/devnet/tx/${hash}`);
      return;
    } catch (e: any) {
      console.log('  Fetch failed:', e.message);
    }
  }

  throw new Error('All Devnet RPC endpoints rejected sendZkapp.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
