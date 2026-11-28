import fs from 'fs';
import {
  Mina,
  PrivateKey,
  AccountUpdate,
  fetchAccount,
} from 'o1js';
import { ShieldedPool } from './ShieldedPool.js';

const useZeko = process.argv.includes('--zeko');

const MINA_DEVNET_ENDPOINTS = [
  'https://devnet-plain-2.gcp.o1test.net/graphql',
  'https://devnet-plain-3.gcp.o1test.net/graphql',
  'https://proxy.devnet.minaexplorer.com/graphql',
  'https://devnet-plain-1.gcp.o1test.net/graphql',
  'https://mina-devnet-graphql.aurowallet.com/graphql',
];

async function main() {
  const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
  const devnetCfg = config.deployAliases.devnet;

  const feePayerKeyData = JSON.parse(
    fs.readFileSync(devnetCfg.feepayerKeyPath, 'utf8')
  );
  const zkAppKeyData = JSON.parse(fs.readFileSync(devnetCfg.keyPath, 'utf8'));

  const feePayerKey = PrivateKey.fromBase58(feePayerKeyData.privateKey);
  const feePayer = feePayerKey.toPublicKey();
  const zkAppKey = PrivateKey.fromBase58(zkAppKeyData.privateKey);
  const zkAppAddress = zkAppKey.toPublicKey();

  const primaryUrl = useZeko
    ? 'https://devnet.zeko.io/graphql'
    : 'https://devnet-plain-1.gcp.o1test.net/graphql';

  const Network = Mina.Network({
    mina: primaryUrl,
    archive: useZeko
      ? 'https://devnet.zeko.io/graphql'
      : 'https://devnet-archive-node-api.gcp.o1test.net',
  });
  Mina.setActiveInstance(Network);

  console.log('Target network:', useZeko ? 'Zeko Devnet (L2)' : 'Mina Devnet (L1)');
  console.log('Fee payer:', feePayer.toBase58());
  console.log('zkApp address:', zkAppAddress.toBase58());

  const payerRes = await fetchAccount({ publicKey: feePayer });
  if (payerRes.error) {
    if (useZeko) {
      throw new Error(
        `Fund your fee payer on Zeko first at https://faucet.zeko.io -> ${feePayer.toBase58()}`
      );
    }
    throw new Error(`Fee payer account not found: ${feePayer.toBase58()}`);
  }

  const currentNonce = payerRes.account.nonce.toString();
  const zkAppAccount = await fetchAccount({ publicKey: zkAppAddress });
  const isNewAccount = Boolean(zkAppAccount.error);

  const cacheFile = useZeko ? 'deploy-tx-zeko.json' : 'deploy-tx-mina.json';
  let txJson: string;

  if (fs.existsSync(cacheFile)) {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (
      cached.zkAppAddress === zkAppAddress.toBase58() &&
      cached.nonce === currentNonce
    ) {
      console.log(`Loaded cached proof from ${cacheFile} (skipping recompile)...`);
      txJson = cached.txJson;
    } else {
      fs.unlinkSync(cacheFile);
      txJson = '';
    }
  } else {
    txJson = '';
  }

  if (!txJson) {
    console.log('Compiling ShieldedPool circuit...');
    await ShieldedPool.compile();

    const zkApp = new ShieldedPool(zkAppAddress);
    console.log('Proving deployment transaction...');
    const tx = await Mina.transaction(
      { sender: feePayer, fee: 0.1e9 },
      async () => {
        if (isNewAccount) {
          AccountUpdate.fundNewAccount(feePayer);
        }
        await zkApp.deploy();
      }
    );
    await tx.prove();
    tx.sign([feePayerKey, zkAppKey]);
    txJson = tx.toJSON();

    fs.writeFileSync(
      cacheFile,
      JSON.stringify(
        {
          zkAppAddress: zkAppAddress.toBase58(),
          nonce: currentNonce,
          txJson,
        },
        null,
        2
      )
    );
    console.log(`Saved signed proof to ${cacheFile}`);
  }

  const endpoints = useZeko
    ? ['https://devnet.zeko.io/graphql']
    : MINA_DEVNET_ENDPOINTS;

  const query = `mutation ($input: SendZkappInput!) {
    sendZkapp(input: $input) {
      zkapp {
        hash
        id
      }
    }
  }`;

  for (const url of endpoints) {
    console.log(`\nBroadcasting to ${url} ...`);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
        body: JSON.stringify({
          query,
          variables: { input: { zkappCommand: JSON.parse(txJson) } },
        }),
      });

      const rawText = await res.text();
      if (!res.ok || rawText.trim().startsWith('<')) {
        console.log(
          `  HTTP ${res.status}: ${rawText.slice(0, 120).replace(/\s+/g, ' ')}`
        );
        continue;
      }

      const parsed = JSON.parse(rawText);
      if (parsed.errors) {
        console.log('  GraphQL error:', JSON.stringify(parsed.errors));
        continue;
      }

      const hash = parsed.data?.sendZkapp?.zkapp?.hash;
      console.log('Deployment accepted! Tx hash:', hash);
      if (!useZeko) {
        console.log(`Track on Minascan: https://minascan.io/devnet/tx/${hash}`);
      }
      return;
    } catch (err: any) {
      console.log('  Network error:', err.message);
    }
  }

  throw new Error('All endpoints rejected or timed out on sendZkapp.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
