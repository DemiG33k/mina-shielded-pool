import NoteInspector from './NoteInspector';
import forge from 'node-forge';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import './App.css';

type TierId = '10' | '100';

interface TierInfo {
  tier: TierId;
  label: string;
  denomination: string;
  relayerFee: string;
  netPayout: string;
  deployed: boolean;
  circuitReady: boolean;
  compileError?: string;
  zkAppAddress: string;
  poolBalance: string;
  nextIndex: string;
  unspentCount?: number;
  treeSynced?: boolean;
  rpcError?: string;
}

interface QueuedJob {
  id: string;
  tier?: TierId;
  leafIndex?: string;
  recipientAddress?: string;
  executeAfter: number;
  minPoolDeposits: number;
  status: 'queued' | 'proving' | 'broadcast' | 'completed' | 'failed';
  createdAt: string;
  txHash?: string;
  error?: string;
}

interface PoolInfo {
  proverStatus?: string;
  proverBusy?: boolean;
  proxyActive?: boolean;
  relayerAddress: string;
  tiers: Record<TierId, TierInfo>;
  queue?: QueuedJob[];
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 120000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptNote(noteObj: any, passphrase: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(noteObj));

  let ciphertextB64: string;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const key = await deriveAesKey(passphrase, salt);
    const cipherBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      plaintext
    );
    ciphertextB64 = bytesToB64(new Uint8Array(cipherBuf));
  } else {
    const keyBin = forge.pkcs5.pbkdf2(
      forge.util.encodeUtf8(passphrase),
      atob(bytesToB64(salt)),
      120000,
      32,
      'sha256'
    );
    const cipher = forge.cipher.createCipher('AES-GCM', keyBin);
    cipher.start({ iv: atob(bytesToB64(iv)), tagLength: 128 });
    cipher.update(forge.util.createBuffer(atob(bytesToB64(plaintext)), 'raw'));
    cipher.finish();
    ciphertextB64 = btoa(cipher.output.getBytes() + cipher.mode.tag.getBytes());
  }

  return {
    encrypted: true,
    cipher: 'AES-256-GCM',
    tier: noteObj.tier || '10',
    leafIndex: noteObj.leafIndex,
    zkAppAddress: noteObj.zkAppAddress,
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    ciphertext: ciphertextB64,
  };
}

async function decryptNote(encObj: any, passphrase: string) {
  const salt = b64ToBytes(encObj.salt);
  const iv = b64ToBytes(encObj.iv);
  const ciphertext = b64ToBytes(encObj.ciphertext);

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const key = await deriveAesKey(passphrase, salt);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }

  if (ciphertext.length < 16) throw new Error('Invalid ciphertext');
  const bodyBytes = ciphertext.slice(0, ciphertext.length - 16);
  const tagBytes = ciphertext.slice(ciphertext.length - 16);
  const keyBin = forge.pkcs5.pbkdf2(
    forge.util.encodeUtf8(passphrase),
    atob(encObj.salt),
    120000,
    32,
    'sha256'
  );
  const decipher = forge.cipher.createDecipher('AES-GCM', keyBin);
  decipher.start({
    iv: atob(encObj.iv),
    tagLength: 128,
    tag: forge.util.createBuffer(atob(bytesToB64(tagBytes)), 'raw'),
  });
  decipher.update(forge.util.createBuffer(atob(bytesToB64(bodyBytes)), 'raw'));
  if (!decipher.finish()) throw new Error('Wrong passphrase');
  return JSON.parse(new TextDecoder().decode(b64ToBytes(btoa(decipher.output.getBytes()))));
}

export default function App() {
  const [pool, setPool] = useState<PoolInfo | null>(null);
  const [selectedTier, setSelectedTier] = useState<TierId>('10');
  const [walletAddr, setWalletAddr] = useState('');
  const [walletBalance, setWalletBalance] = useState('');
  const [tab, setTab] = useState<'shield' | 'unshield'>('shield');
  const [busy, setBusy] = useState(false);

  const [syncMsg, setSyncMsg] = useState('');
  const [notePassphrase, setNotePassphrase] = useState('');
  const [depositStatus, setDepositStatus] = useState('');
  const [lastNoteJson, setLastNoteJson] = useState('');
  const [depositTxHash, setDepositTxHash] = useState('');

  const [noteInput, setNoteInput] = useState('');
  const [unlockPassphrase, setUnlockPassphrase] = useState('');
  const [recipientAddr, setRecipientAddr] = useState('');
  const [generatedWallet, setGeneratedWallet] = useState<{
    publicKey: string;
    privateKey: string;
  } | null>(null);
  const [delaySeconds, setDelaySeconds] = useState(0);
  const [minCrowd, setMinCrowd] = useState(1);
  const [withdrawStatus, setWithdrawStatus] = useState('');
  const [withdrawTxHash, setWithdrawTxHash] = useState('');


  type ExecutionMode = 'browser-blind' | 'browser-self' | 'pi-server';
  const [execMode, setExecMode] = useState<ExecutionMode>('browser-blind');
  const workerRef = useRef<Worker | null>(null);
  const pendingWorkerRef = useRef<Record<string, { resolve: (v: any) => void; reject: (e: Error) => void; onProgress?: (m: string) => void }>>({});

  function runWorkerTask(action: string, payload: any, onProgress?: (msg: string) => void): Promise<any> {
    if (!workerRef.current) {
      workerRef.current = new Worker(new URL('./zk-worker.ts', import.meta.url), { type: 'module' });
      workerRef.current.onmessage = (ev: MessageEvent) => {
        const { id, type, data, error, message } = ev.data || {};
        const entry = pendingWorkerRef.current[id];
        if (!entry) return;
        if (type === 'progress' && entry.onProgress && message) {
          entry.onProgress(message);
        } else if (type === 'result') {
          delete pendingWorkerRef.current[id];
          entry.resolve(data);
        } else if (type === 'error') {
          delete pendingWorkerRef.current[id];
          entry.reject(new Error(error || 'Worker error'));
        }
      };
    }
    const reqId = `wk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      pendingWorkerRef.current[reqId] = { resolve, reject, onProgress };
      workerRef.current!.postMessage({ id: reqId, action, payload });
    });
  }

  const activePool: TierInfo | undefined = pool?.tiers?.[selectedTier];

  async function refreshPool() {
    try {
      const res = await fetch('/api/info');
      const data = await res.json();
      if (res.ok) {
        setPool(data);
        if (busy && data.proverStatus && data.proverStatus !== 'Ready') {
          if (tab === 'shield') setDepositStatus(data.proverStatus);
          else setWithdrawStatus(data.proverStatus);
        }
      }
    } catch {}
  }

  async function refreshWalletBalance(addr: string) {
    if (!addr) return;
    try {
      const res = await fetch(`/api/check-account?address=${addr}`);
      const data = await res.json();
      setWalletBalance((Number(data.balance || 0) / 1e9).toFixed(2));
    } catch {
      setWalletBalance('0.00');
    }
  }

  useEffect(() => {
    refreshPool();
    const timer = setInterval(refreshPool, busy ? 2000 : 5000);
    return () => clearInterval(timer);
  }, [busy, tab]);

  // Auto-select matching pool tier when a note is pasted or uploaded
  useEffect(() => {
    try {
      const parsed = JSON.parse(noteInput);
      if (parsed.tier === '100' || parsed.tier === 100) {
        setSelectedTier('100');
      } else if (
        pool?.tiers?.['100']?.zkAppAddress &&
        parsed.zkAppAddress === pool.tiers['100'].zkAppAddress
      ) {
        setSelectedTier('100');
      } else if (parsed.tier === '10' || parsed.tier === 10) {
        setSelectedTier('10');
      }
    } catch {}
  }, [noteInput, pool]);

  async function connectAuro() {
    const mina = (window as any).mina;
    if (!mina) {
      alert('Auro Wallet extension not detected in this browser.');
      return;
    }
    const accounts: string[] = await mina.requestAccounts();
    if (accounts?.[0]) {
      setWalletAddr(accounts[0]);
      await refreshWalletBalance(accounts[0]);
    }
  }

  async function downloadNoteFile(noteObj: any) {
    const useEncryption = notePassphrase.trim().length > 0;
    const payload = useEncryption
      ? await encryptNote(noteObj, notePassphrase.trim())
      : noteObj;
    const jsonStr = JSON.stringify(payload, null, 2);
    setLastNoteJson(jsonStr);

    const tierTag = noteObj.tier === '100' ? '100mina-' : '';
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = useEncryption
      ? `mina-shield-note-${tierTag}${noteObj.leafIndex}.enc.json`
      : `mina-shield-note-${tierTag}${noteObj.leafIndex}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImportSyncNote(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target?.files;
    if (!files || files.length === 0) return;
    setSyncMsg('Verifying note file against on-chain Merkle root...');
    try {
      for (let i = 0; i < files.length; i++) {
        const text = await files[i].text();
        let parsed = JSON.parse(text);
        if (parsed.encrypted) {
          if (!notePassphrase.trim()) {
            throw new Error('Enter your note passphrase below before importing an encrypted note.');
          }
          parsed = await decryptNote(parsed, notePassphrase.trim());
        }
        const res = await fetch('/api/import-note', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: parsed, tier: selectedTier }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Import failed');
      }
      setSyncMsg('Synced! Merkle root matches on-chain.');
      await refreshPool();
    } catch (err: any) {
      setSyncMsg(`Sync failed: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  }


  async function handleShield() {
    if (!activePool || !walletAddr || busy) return;
    if (execMode === 'pi-server' && !activePool.circuitReady) return;
    setDepositTxHash('');
    setBusy(true);
    try {
      let txJson: any;
      let noteObj: any;

      if (execMode === 'pi-server') {
        setDepositStatus(`Step 1/3 (${activePool.label}): Connecting to local relayer prover...`);
        const res = await fetch('/api/build-deposit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ depositorAddress: walletAddr, tier: selectedTier }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to build deposit');
        txJson = data.txJson;
        noteObj = data.note;
      } else {
        const resData = await runWorkerTask(
          'buildDeposit',
          {
            tier: selectedTier,
            zkAppAddress: activePool.zkAppAddress,
            depositorAddress: walletAddr,
            denomination: activePool.denomination,
            originUrl: window.location.origin,
          },
          (msg) => setDepositStatus(msg)
        );
        txJson = resData.txJson;
        noteObj = resData.note;
        try {
          await fetch('/api/record-pending-commitment', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tier: selectedTier, leafIndex: noteObj.leafIndex, commitment: noteObj.commitment }),
          });
        } catch {}
      }

      await downloadNoteFile(noteObj);
      setDepositStatus(
        `Secret note downloaded! Approve the ${activePool.label} transaction in Auro Wallet...`
      );

      const mina = (window as any).mina;
      const sent = await mina.sendTransaction({
        transaction: txJson,
        feePayer: { fee: 0.1, memo: `Shield ${activePool.label}` },
      });

      if (sent?.hash) {
        setDepositTxHash(sent.hash);
        setDepositStatus('Deposit broadcast! Wait ~3 mins for Devnet block inclusion before withdrawing.');
        setTimeout(() => {
          refreshPool();
          refreshWalletBalance(walletAddr);
        }, 10000);
      }
    } catch (err: any) {
      setDepositStatus(`Deposit failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateFreshWallet() {
    const res = await fetch('/api/generate-wallet');
    const w = await res.json();
    setGeneratedWallet(w);
    setRecipientAddr(w.publicKey);
  }

  function handleFileUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setNoteInput(String(reader.result || ''));
    reader.readAsText(file);
  }


  async function handleUnshield() {
    if (!activePool || busy) return;
    if (execMode === 'pi-server' && !activePool.circuitReady) return;
    setWithdrawTxHash('');
    setBusy(true);
    try {
      let parsedNote = JSON.parse(noteInput);
      if (parsedNote.encrypted) {
        if (!unlockPassphrase.trim()) {
          throw new Error('This note is encrypted — enter its passphrase to unlock it in memory.');
        }
        try {
          parsedNote = await decryptNote(parsedNote, unlockPassphrase.trim());
        } catch {
          throw new Error('Wrong passphrase — unable to decrypt withdrawal note.');
        }
      }

      if (!recipientAddr.startsWith('B62')) {
        throw new Error('Enter a valid Mina B62q... recipient address.');
      }

      if (execMode === 'browser-self') {
        if (!walletAddr) {
          throw new Error('Connect your funded burner Auro Wallet first to self-relay (0 MINA fee).');
        }
        const built = await runWorkerTask(
          'buildWithdrawal',
          {
            tier: selectedTier,
            zkAppAddress: activePool.zkAppAddress,
            note: parsedNote,
            recipientAddress: recipientAddr.trim(),
            feePayerAddress: walletAddr,
            relayerAddress: walletAddr,
            relayerFeeNanomina: '0',
            originUrl: window.location.origin,
          },
          (msg) => setWithdrawStatus(msg)
        );
        setWithdrawStatus('Approve self-relayed withdrawal in Auro Wallet (0 MINA relayer fee)...');
        const mina = (window as any).mina;
        const sent = await mina.sendTransaction({
          transaction: built.txJson,
          feePayer: { fee: 0.1, memo: `Unshield ${activePool.label} Self-Relay` },
        });
        setNoteInput('');
        setUnlockPassphrase('');
        setGeneratedWallet(null);
        if (sent?.hash) {
          setWithdrawTxHash(sent.hash);
          setWithdrawStatus('Self-relayed withdrawal broadcast via Auro (0 MINA relayer fee) & local note wiped!');
        }
        setTimeout(() => { refreshPool(); refreshWalletBalance(walletAddr); }, 10000);
        return;
      }

      if (execMode === 'browser-blind') {
        if (!pool?.relayerAddress) {
          throw new Error('Pi blind relayer address unavailable — switch to Browser Self-Relay (Auro) or Pi Server.');
        }
        const built = await runWorkerTask(
          'buildWithdrawal',
          {
            tier: selectedTier,
            zkAppAddress: activePool.zkAppAddress,
            note: parsedNote,
            recipientAddress: recipientAddr.trim(),
            feePayerAddress: pool.relayerAddress,
            relayerAddress: pool.relayerAddress,
            relayerFeeNanomina: activePool.relayerFee || '1200000000',
            originUrl: window.location.origin,
          },
          (msg) => setWithdrawStatus(msg)
        );

        if (delaySeconds > 0 || minCrowd > 1) {
          setWithdrawStatus('Submitting pre-proved blind withdrawal to Pi stealth queue...');
          const bqRes = await fetch('/api/blind-queue', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              txJson: built.txJson,
              tier: selectedTier,
              maxDelaySeconds: delaySeconds,
              minPoolDeposits: minCrowd,
            }),
          });
          const bqData = await bqRes.json();
          if (!bqRes.ok) throw new Error(bqData.error || 'Blind queue rejected withdrawal');
          setNoteInput('');
          setUnlockPassphrase('');
          setGeneratedWallet(null);
          setWithdrawStatus(`Queued blind ${bqData.tier} MINA withdrawal (executes after ${new Date(bqData.executeAfter).toLocaleTimeString()}).`);
          await refreshPool();
          return;
        }

        setWithdrawStatus('Sending zero-knowledge proof to blind Pi relayer...');
        const brRes = await fetch('/api/blind-relay', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ txJson: built.txJson, tier: selectedTier }),
        });
        const brData = await brRes.json();
        if (!brRes.ok) throw new Error(brData.error || 'Blind relayer rejected withdrawal');
        setNoteInput('');
        setUnlockPassphrase('');
        setGeneratedWallet(null);
        setWithdrawTxHash(brData.hash);
        setWithdrawStatus('Blind withdrawal broadcast by Pi relayer (secrets never left your browser) & note wiped!');
        setTimeout(refreshPool, 10000);
        return;
      }

      if (delaySeconds > 0 || minCrowd > 1) {
        setWithdrawStatus('Validating note & scheduling in persistent Pi 4 stealth queue...');
        const qRes = await fetch('/api/queue-withdraw', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            note: parsedNote,
            recipientAddress: recipientAddr.trim(),
            maxDelaySeconds: delaySeconds,
            minPoolDeposits: minCrowd,
            tier: selectedTier,
          }),
        });
        const qData = await qRes.json();
        if (!qRes.ok) throw new Error(qData.error || 'Failed to schedule withdrawal');

        setNoteInput('');
        setUnlockPassphrase('');
        setGeneratedWallet(null);
        setWithdrawStatus(
          `Scheduled ${qData.tier} MINA withdrawal in stealth queue (executes after ${new Date(
            qData.executeAfter
          ).toLocaleTimeString()} once pool has ≥ ${qData.minPoolDeposits} deposits). You can safely close this tab!`
        );
        await refreshPool();
        return;
      }

      setWithdrawStatus(`Step 1/4 (${activePool.label}): Connecting to local relayer prover...`);
      const relayRes = await fetch('/api/relay-withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: parsedNote,
          recipientAddress: recipientAddr.trim(),
          tier: selectedTier,
        }),
      });
      const relayData = await relayRes.json();
      if (!relayRes.ok) throw new Error(relayData.error || 'Relayer rejected withdrawal');

      setNoteInput('');
      setUnlockPassphrase('');
      setGeneratedWallet(null);
      setWithdrawTxHash(relayData.hash);
      setWithdrawStatus('Anonymous withdrawal relayed & local note wiped from browser memory!');
      setTimeout(refreshPool, 10000);
    } catch (err: any) {
      setWithdrawStatus(`Withdrawal failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelQueue(id: string) {
    await fetch('/api/cancel-queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    await refreshPool();
  }

  const [resyncingLedger, setResyncingLedger] = useState(false);
  const [resyncBanner, setResyncBanner] = useState('');

  async function handleResyncLedger(tier?: TierId) {
    setResyncingLedger(true);
    setResyncBanner('');
    try {
      const r = await fetch('/api/resync-ledger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: tier || 'all', force: true }),
      });
      const d = await r.json();
      if (r.ok && d.ok) {
        const tRes = d.results?.[selectedTier] || (Object.values(d.results || {})[0] as any);
        setResyncBanner(
          tRes?.treeSynced
            ? `Synced (${tRes.deposits} deposits, ${tRes.nullifiers} spent)`
            : tRes?.rpcError || 'Archive sync incomplete'
        );
        await refreshPool();
      } else {
        setResyncBanner(d?.error || 'Resync failed');
      }
    } catch (e: any) {
      setResyncBanner(e?.message || 'Network error');
    } finally {
      setResyncingLedger(false);
    }
  }

  const circuitReady = Boolean(activePool?.circuitReady);
  const crowdCount = Number(activePool?.nextIndex || 0);
  const crowdLabel =
    crowdCount >= 10
      ? 'Strong Crowd'
      : crowdCount >= 3
      ? 'Moderate Crowd'
      : '1-of-1 Low Crowd (Wait for More Deposits)';
  const parsedPreview = (() => {
    try {
      return JSON.parse(noteInput);
    } catch {
      return null;
    }
  })();

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <div>
            <h1>MINA SHIELDED POOL</h1>
            <p>Zero-Knowledge Multi-Tier Privacy Vault · Stealth Relayer</p>
          </div>
        </div>

        <div className="wallet-box">
          {walletAddr ? (
            <div className="connected-pill">
              <span>{walletBalance} MINA</span>
              <code>{walletAddr.slice(0, 6)}...{walletAddr.slice(-6)}</code>
            </div>
          ) : (
            <button className="btn-primary" onClick={connectAuro}>
              Connect Auro Wallet
            </button>
          )}
        </div>
      </header>

      <div className="tier-bar">
        <span>Pool Denomination Tier</span>
        <div className="tier-pills">
          <button
            className={selectedTier === '10' ? 'tier-pill active' : 'tier-pill'}
            onClick={() => setSelectedTier('10')}
          >
            10 MINA Pool
          </button>
          <button
            className={selectedTier === '100' ? 'tier-pill active' : 'tier-pill'}
            onClick={() => setSelectedTier('100')}
          >
            100 MINA Pool
          </button>
        </div>
      </div>


      <div className="tier-bar">
        <span>v3 Proving & Relay Mode</span>
        <div className="tier-pills">
          <button
            className={execMode === 'browser-blind' ? 'tier-pill active' : 'tier-pill'}
            onClick={() => setExecMode('browser-blind')}
          >
            Browser Prover + Blind Pi (0 MINA Burner)
          </button>
          <button
            className={execMode === 'browser-self' ? 'tier-pill active' : 'tier-pill'}
            onClick={() => setExecMode('browser-self')}
          >
            Browser Self-Relay (Auro · 0 MINA Fee)
          </button>
          <button
            className={execMode === 'pi-server' ? 'tier-pill active' : 'tier-pill'}
            onClick={() => setExecMode('pi-server')}
          >
            Pi 4 Server Prover
          </button>
        </div>
      </div>

      <section className="stats-grid">
        <div className="stat-card">
          <label>{selectedTier} MINA Pool TVL</label>
          <strong>{activePool ? (Number(activePool.poolBalance) / 1e9).toFixed(1) : '—'} MINA</strong>
          <span>Fixed {selectedTier} MINA denomination</span>
        </div>
        <div className="stat-card">
          <label>Anonymity Set ({selectedTier} MINA)</label>
          <strong>{crowdCount} Deposits</strong>
          <div style={{ marginTop: '0.45rem', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={resyncingLedger}
              onClick={() => handleResyncLedger(selectedTier)}
              style={{
                padding: '0.22rem 0.6rem',
                fontSize: '0.75rem',
                borderRadius: '6px',
                border: '1px solid rgba(255,255,255,0.22)',
                background: 'rgba(255,255,255,0.08)',
                color: '#e2e8f0',
                cursor: resyncingLedger ? 'wait' : 'pointer',
              }}
            >
              {resyncingLedger ? 'Syncing GraphQL...' : 'Resync Ledger'}
            </button>
            {resyncBanner && <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{resyncBanner}</span>}
          </div>
          <span className={`badge ${crowdCount >= 3 ? 'good' : 'warn'}`}>{crowdLabel}</span>
        </div>
        <div className="stat-card">
          <label>ZK Prover & Privacy</label>
          <strong>
            {!activePool?.deployed
              ? 'Not Deployed'
              : circuitReady
              ? 'Ready'
              : 'Compiling...'}
          </strong>
          <span>{execMode === 'browser-self' ? 'Browser Worker + Auro Self-Relay' : execMode === 'browser-blind' ? 'Browser Worker + Blind Pi Relayer' : pool?.proxyActive ? 'Proxy Active · Pi 4 Prover' : 'Pi 4 Native Prover'}</span>
        </div>
      </section>

      <main className="vault-card">
        <div className="tabs">
          <button
            className={tab === 'shield' ? 'tab active' : 'tab'}
            onClick={() => setTab('shield')}
          >
            1. Shield (Deposit {selectedTier} MINA)
          </button>
          <button
            className={tab === 'unshield' ? 'tab active' : 'tab'}
            onClick={() => setTab('unshield')}
          >
            2. Unshield (Stealth Withdraw)
          </button>
        </div>

        {activePool && !activePool.deployed && (
          <div className="panel">
            <div className="warning-box">
              <strong>{selectedTier} MINA Pool Contract Not Deployed Yet:</strong>
              <span>
                Run <code>node build/src/deploy-100.js</code> on <code>local relayer</code> and restart <code>shielded-pool</code> to activate the 100 MINA vault.
              </span>
            </div>
          </div>
        )}

        {activePool?.deployed && tab === 'shield' && (
          <div className="panel">
            <p className="hint">
              Locks <strong>{selectedTier} MINA</strong> into the shared zkApp vault and downloads a secret withdrawal note. Add an optional passphrase below to encrypt your note file at rest with AES-256-GCM.
            </p>

            {activePool.treeSynced === false && (
              <div className="warning-box">
                <strong>Merkle Ledger Sync Required ({crowdCount} on-chain deposits):</strong>
                <div style={{ margin: '0.4rem 0' }}>
                  <button
                    type="button"
                    disabled={resyncingLedger}
                    onClick={() => handleResyncLedger(selectedTier)}
                    style={{
                      padding: '0.3rem 0.7rem',
                      fontSize: '0.8rem',
                      borderRadius: '6px',
                      border: '1px solid rgba(251,191,36,0.5)',
                      background: 'rgba(251,191,36,0.15)',
                      color: '#fde68a',
                      cursor: resyncingLedger ? 'wait' : 'pointer',
                    }}
                  >
                    {resyncingLedger ? 'Resyncing from Devnet Archive...' : 'Resync from Devnet GraphQL'}
                  </button>
                </div>
                <span>
                  Select your existing <code>mina-shield-note-*.json</code> file(s) to sync the local Merkle tree:
                </span>
                <label className="file-btn" style={{ alignSelf: 'flex-start' }}>
                  Select Note JSON File(s)
                  <input type="file" accept=".json" multiple onChange={handleImportSyncNote} hidden />
                </label>
                {syncMsg && <span>{syncMsg}</span>}
              </div>
            )}

            <div className="field-group">
              <label>Optional Note Encryption Passphrase (AES-256-GCM)</label>
              <input
                type="password" autoComplete="new-password"
                placeholder="Leave blank for standard JSON, or enter a password to encrypt file..."
                value={notePassphrase}
                onChange={(e) => setNotePassphrase(e.target.value)}
              />
            </div>

            <div className="summary-row">
              <span>{selectedTier} MINA Vault Contract</span>
              <code>{activePool.zkAppAddress || 'Loading...'}</code>
            </div>
            <div className="summary-row">
              <span>Deposit Amount</span>
              <strong>{selectedTier}.0 MINA + 0.1 MINA gas</strong>
            </div>

            {!walletAddr ? (
              <button className="btn-action" onClick={connectAuro}>
                Connect Auro Wallet
              </button>
            ) : (
              <button
                className="btn-action"
                disabled={(execMode === 'pi-server' && !circuitReady) || busy || (execMode === 'pi-server' && activePool.treeSynced === false)}
                onClick={handleShield}
              >
                {execMode === 'pi-server' && !circuitReady
                  ? `Loading ${selectedTier} MINA ZK Circuit...`
                  : execMode === 'pi-server' && activePool.treeSynced === false
                  ? 'Sync Deposit Note Above First'
                  : busy
                  ? (execMode === 'pi-server' ? 'Generating Proof on Pi 4...' : 'Proving in Browser Worker...')
                  : notePassphrase.trim()
                  ? `Generate Encrypted Note & Shield ${selectedTier} MINA`
                  : `Generate Secret & Shield ${selectedTier} MINA`}
              </button>
            )}

            {depositStatus && <div className="status-box">{depositStatus}</div>}

            {depositTxHash && (
              <a
                className="explorer-link"
                href={`https://minascan.io/devnet/tx/${depositTxHash}`}
                target="_blank"
                rel="noreferrer"
              >
                View Deposit on Minascan →
              </a>
            )}

            {lastNoteJson && (
              <div className="note-backup">
                <div className="note-header">
                  <span>Backup Secret Note (Auto-Downloaded)</span>
                  <button
                    className="btn-small"
                    onClick={() => navigator.clipboard.writeText(lastNoteJson)}
                  >
                    Copy JSON
                  </button>
                </div>
                <pre>{lastNoteJson}</pre>
              </div>
            )}
          </div>
        )}

        {activePool?.deployed && tab === 'unshield' && (
          <div className="panel">
            <p className="hint">
              Proves Merkle membership in the <strong>{selectedTier} MINA</strong> pool and relays to a <strong>0 MINA</strong> fresh wallet. Use the persistent server stealth queue to randomize timing and wait for a larger anonymity crowd even after closing your browser.
            </p>

            {crowdCount <= 1 && (
              <div className="warning-box">
                <strong>Low Anonymity Set Warning ({crowdCount} deposit in {selectedTier} MINA pool):</strong>
                <span>
                  Withdrawing while you are the sole depositor reveals timing correlation. Make additional deposits first or set <strong>Minimum Pool Crowd</strong> below to 3+.
                </span>
              </div>
            )}

            <div className="field-group">
              <div className="field-label-row">
                <label>Secret Withdrawal Note (.json or .enc.json)</label>
                <label className="file-btn">
                  Upload File
                  <input type="file" accept=".json" onChange={handleFileUpload} hidden />
                </label>
              </div>
              <textarea
                rows={4}
                placeholder="Paste contents of mina-shield-note-*.json here..."
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
              />
            </div>

            {parsedPreview?.encrypted && (
              <div className="field-group">
                <label>Note Decryption Passphrase</label>
                <input
                  type="password" autoComplete="new-password"
                  placeholder="Enter passphrase used when shielding..."
                  value={unlockPassphrase}
                  onChange={(e) => setUnlockPassphrase(e.target.value)}
                />
              </div>
            )}

            <div className="field-group">
              <div className="field-label-row">
                <label>Fresh Recipient Address (Unlinked)</label>
                <button className="btn-small" onClick={handleGenerateFreshWallet}>
                  + Generate Fresh Wallet
                </button>
              </div>
              <input
                type="text"
                placeholder="B62q..."
                value={recipientAddr}
                onChange={(e) => setRecipientAddr(e.target.value)}
              />
            </div>

            {generatedWallet && (
              <div className="warning-box">
                <strong>Save this fresh wallet private key before withdrawing (auto-wiped after submit):</strong>
                <code>{generatedWallet.privateKey}</code>
              </div>
            )}

            <div className="field-group">
              <label>Server-Side Stealth Timing Delay (Survives Closing Browser)</label>
              <select
                value={delaySeconds}
                onChange={(e) => setDelaySeconds(Number(e.target.value))}
              >
                <option value={0}>Instant Broadcast (Testing)</option>
                <option value={300}>Stealth Queue: Random 15s – 5 mins</option>
                <option value={1800}>Stealth Queue: Random 15s – 30 mins</option>
                <option value={7200}>Stealth Queue: Random 15s – 2 hours</option>
              </select>
            </div>

            <div className="field-group">
              <label>Minimum Pool Crowd Before Release</label>
              <select
                value={minCrowd}
                onChange={(e) => setMinCrowd(Number(e.target.value))}
              >
                <option value={1}>Release immediately (1+ deposits)</option>
                <option value={3}>Hold until pool has ≥ 3 deposits</option>
                <option value={5}>Hold until pool has ≥ 5 deposits</option>
              </select>
            </div>

            <div className="summary-row">
              <span>Relayer Fee (Covers Gas + New Account)</span>
              <span>{execMode === 'browser-self' ? '0.0 MINA (Auro Gas Only)' : '1.2 MINA'}</span>
            </div>
            <div className="summary-row">
              <span>Net Anonymous Payout</span>
              <strong>{execMode === 'browser-self' ? `${selectedTier}.0` : activePool.netPayout} MINA</strong>
            </div>

            <button
              className="btn-action"
              disabled={(execMode === 'pi-server' && !circuitReady) || !noteInput || !recipientAddr || busy}
              onClick={handleUnshield}
            >
              {execMode === 'pi-server' && !circuitReady
                ? `Loading ${selectedTier} MINA ZK Circuit...`
                : busy
                ? (execMode === 'pi-server' ? 'Processing on Pi 4...' : 'Proving in Browser Worker...')
                : delaySeconds > 0 || minCrowd > 1
                ? `Schedule ${selectedTier} MINA Stealth Withdrawal`
                : `Prove & Relay ${selectedTier} MINA Withdrawal`}
            </button>

            {withdrawStatus && <div className="status-box">{withdrawStatus}</div>}

            {withdrawTxHash && (
              <a
                className="explorer-link"
                href={`https://minascan.io/devnet/tx/${withdrawTxHash}`}
                target="_blank"
                rel="noreferrer"
              >
                View Anonymous Withdrawal on Minascan →
              </a>
            )}

            {pool?.queue && pool.queue.length > 0 && (
              <div className="note-backup">
                <div className="note-header">
                  <span>Server Stealth Queue ({pool.queue.length}){' '}<button type="button" onClick={async () => { await fetch('/api/clear-queue', { method: 'POST' }); }} style={{ marginLeft: '0.75rem', padding: '0.2rem 0.55rem', fontSize: '0.75rem', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.2)', background: 'rgba(255,255,255,0.08)', color: '#cbd5e1', cursor: 'pointer' }}>Clear Finished</button></span>
                </div>
                {pool.queue.map((job) => (
                  <div key={job.id} className="summary-row" style={{ marginTop: 8 }}>
                    <span>
                      [{job.tier || '10'} MINA] Job {job.id} (<strong>{job.status}</strong>
                      {job.status === 'queued'
                        ? ` · after ${new Date(job.executeAfter).toLocaleTimeString()} · ≥${job.minPoolDeposits} deposits`
                        : ''}
                      {job.error ? ` · ${job.error}` : ''})
                    </span>
                    {job.txHash ? (
                      <a
                        className="explorer-link"
                        href={`https://minascan.io/devnet/tx/${job.txHash}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Minascan →
                      </a>
                    ) : job.status === 'queued' ? (
                      <button className="btn-small" onClick={() => handleCancelQueue(job.id)}>
                        Cancel
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </main>
          <NoteInspector
        decryptNoteFn={decryptNote}
        connectedAddress={walletAddr || undefined}
      />
</div>
  );
}
