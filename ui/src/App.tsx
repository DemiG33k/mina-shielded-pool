import { useEffect, useState } from 'react';
import './App.css';

interface PoolInfo {
  circuitReady: boolean;
  compileError?: string;
  proverStatus?: string;
  treeSynced?: boolean;
  rpcError?: string;
  zkAppAddress: string;
  relayerAddress: string;
  denomination: string;
  relayerFee: string;
  poolBalance: string;
  nextIndex: string;
}

export default function App() {
  const [pool, setPool] = useState(null as PoolInfo | null);
  const [walletAddr, setWalletAddr] = useState('');
  const [walletBalance, setWalletBalance] = useState('');
  const [tab, setTab] = useState('shield');
  const [busy, setBusy] = useState(false);

  // Shield state
  const [depositStatus, setDepositStatus] = useState('');
  const [lastNoteJson, setLastNoteJson] = useState('');
  const [depositTxHash, setDepositTxHash] = useState('');

  // Unshield state
  const [noteInput, setNoteInput] = useState('');
  const [recipientAddr, setRecipientAddr] = useState('');
  const [generatedWallet, setGeneratedWallet] = useState(
    null as { publicKey: string; privateKey: string } | null
  );
  const [delaySeconds, setDelaySeconds] = useState(0);
  const [countdown, setCountdown] = useState(0);
  const [withdrawStatus, setWithdrawStatus] = useState('');
  const [withdrawTxHash, setWithdrawTxHash] = useState('');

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
    } catch {
      // ignore transient poll error
    }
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

  function downloadNoteFile(noteObj: any) {
    const jsonStr = JSON.stringify(noteObj, null, 2);
    setLastNoteJson(jsonStr);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mina-shield-note-${noteObj.leafIndex}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImportSyncNote(e: any) {
    const file = e.target?.files?.[0];
    if (!file) return;
    const text = await file.text();
    try {
      const parsed = JSON.parse(text);
      const res = await fetch('/api/import-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: parsed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Import failed');
      setDepositStatus('Merkle tree synced with on-chain root! Ready to deposit.');
      await refreshPool();
    } catch (err: any) {
      setDepositStatus(`Sync error: ${err.message}`);
    }
  }

  async function handleShield() {
    if (!pool || !walletAddr || !pool.circuitReady || busy) return;
    setDepositTxHash('');
    setBusy(true);
    try {
      setDepositStatus('Step 1/3: Connecting to pi-rubberduck prover...');
      const res = await fetch('/api/build-deposit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositorAddress: walletAddr }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to build deposit');

      downloadNoteFile(data.note);
      setDepositStatus('Secret note downloaded! Approve the 10 MINA transaction in Auro Wallet...');

      const mina = (window as any).mina;
      const sent = await mina.sendTransaction({
        transaction: data.txJson,
        feePayer: { fee: 0.1, memo: 'Shield 10 MINA' },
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

  function handleFileUpload(e: any) {
    const file = e.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setNoteInput(String(reader.result || ''));
    reader.readAsText(file);
  }

  async function handleUnshield() {
    if (!pool || !pool.circuitReady || busy) return;
    setWithdrawTxHash('');
    setBusy(true);
    try {
      const parsedNote = JSON.parse(noteInput);
      if (!recipientAddr.startsWith('B62')) {
        throw new Error('Enter a valid Mina B62q... recipient address.');
      }

      if (delaySeconds > 0) {
        const wait = Math.max(10, Math.floor(Math.random() * delaySeconds));
        for (let s = wait; s > 0; s--) {
          setCountdown(s);
          setWithdrawStatus(`Privacy timer active: waiting ${s}s to break block timing link...`);
          await new Promise((r) => setTimeout(r, 1000));
        }
        setCountdown(0);
      }

      setWithdrawStatus('Step 1/4: Connecting to pi-rubberduck prover...');
      const relayRes = await fetch('/api/relay-withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          note: parsedNote,
          recipientAddress: recipientAddr.trim(),
        }),
      });
      const relayData = await relayRes.json();
      if (!relayRes.ok) throw new Error(relayData.error || 'Relayer rejected withdrawal');

      setWithdrawTxHash(relayData.hash);
      setWithdrawStatus('Anonymous withdrawal relayed! Your old wallet never touched this transaction.');
      setTimeout(refreshPool, 10000);
    } catch (err: any) {
      setCountdown(0);
      setWithdrawStatus(`Withdrawal failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  const circuitReady = Boolean(pool?.circuitReady);
  const crowdCount = Number(pool?.nextIndex || 0);
  const crowdLabel =
    crowdCount >= 10 ? 'Strong Crowd' : crowdCount >= 3 ? 'Moderate Crowd' : 'Low Crowd (Testing)';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <div>
            <h1>MINA SHIELDED POOL</h1>
            <p>Zero-Knowledge Commitment–Nullifier Vault · Devnet</p>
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

      <section className="stats-grid">
        <div className="stat-card">
          <label>Shielded Pool TVL</label>
          <strong>{pool ? (Number(pool.poolBalance) / 1e9).toFixed(1) : '—'} MINA</strong>
          <span>Fixed 10 MINA denomination</span>
        </div>
        <div className="stat-card">
          <label>Anonymity Set</label>
          <strong>{crowdCount} Deposits</strong>
          <span className={`badge ${crowdCount >= 3 ? 'good' : 'warn'}`}>{crowdLabel}</span>
        </div>
        <div className="stat-card">
          <label>ZK Prover Engine</label>
          <strong>{circuitReady ? 'Ready' : 'Compiling...'}</strong>
          <span>pi-rubberduck Native Prover</span>
        </div>
      </section>

      <main className="vault-card">
        <div className="tabs">
          <button
            className={tab === 'shield' ? 'tab active' : 'tab'}
            onClick={() => setTab('shield')}
          >
            1. Shield (Deposit 10 MINA)
          </button>
          <button
            className={tab === 'unshield' ? 'tab active' : 'tab'}
            onClick={() => setTab('unshield')}
          >
            2. Unshield (Anonymous Withdraw)
          </button>
        </div>

        {tab === 'shield' ? (
          <div className="panel">
            <p className="hint">
              Locks <strong>10 MINA</strong> into the shared zkApp vault and downloads a secret withdrawal note. Keep that JSON file safe—it is the only key that can unlock your funds later.
            </p>

            {pool && pool.treeSynced === false && (
              <div className="warning-box">
                <strong>Merkle Ledger Sync Required:</strong>
                <span>
                  Devnet archive is offline and Deposit #0 is not in local cache yet. Upload{' '}
                  <code>mina-shield-note-0.json</code> once to sync:
                </span>
                <label className="file-btn" style={{ alignSelf: 'flex-start' }}>
                  Upload mina-shield-note-0.json
                  <input type="file" accept=".json" onChange={handleImportSyncNote} hidden />
                </label>
              </div>
            )}

            <div className="summary-row">
              <span>Vault Contract</span>
              <code>{pool?.zkAppAddress || 'Loading...'}</code>
            </div>
            <div className="summary-row">
              <span>Deposit Amount</span>
              <strong>10.0 MINA + 0.1 MINA gas</strong>
            </div>

            <button
              className="btn-action"
              disabled={!walletAddr || !circuitReady || busy || pool?.treeSynced === false}
              onClick={handleShield}
            >
              {!walletAddr
                ? 'Connect Auro Wallet First'
                : !circuitReady
                ? 'Loading ZK Circuit...'
                : pool?.treeSynced === false
                ? 'Sync Deposit #0 Note Above First'
                : busy
                ? 'Generating Proof on Pi 4...'
                : 'Generate Secret & Shield 10 MINA'}
            </button>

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
        ) : (
          <div className="panel">
            <p className="hint">
              Proves membership in the Merkle tree and submits via the gasless relayer. Your fresh wallet needs <strong>0 MINA</strong> to receive funds.
            </p>

            <div className="field-group">
              <div className="field-label-row">
                <label>Secret Withdrawal Note (.json)</label>
                <label className="file-btn">
                  Upload File
                  <input type="file" accept=".json" onChange={handleFileUpload} hidden />
                </label>
              </div>
              <textarea
                rows={4}
                placeholder='Paste contents of mina-shield-note-0.json here...'
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
              />
            </div>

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
                <strong>Save this fresh wallet private key before withdrawing (import into Auro Wallet):</strong>
                <code>{generatedWallet.privateKey}</code>
              </div>
            )}

            <div className="field-group">
              <label>Anti-Timing Correlation Delay</label>
              <select
                value={delaySeconds}
                onChange={(e) => setDelaySeconds(Number(e.target.value))}
              >
                <option value={0}>Instant Broadcast (Testing)</option>
                <option value={120}>Random Delay (10s – 2 mins)</option>
                <option value={900}>Random Delay (10s – 15 mins)</option>
              </select>
            </div>

            <div className="summary-row">
              <span>Relayer Fee (Covers Gas + New Account)</span>
              <span>1.2 MINA</span>
            </div>
            <div className="summary-row">
              <span>Net Anonymous Payout</span>
              <strong>8.8 MINA</strong>
            </div>

            <button
              className="btn-action"
              disabled={!circuitReady || !noteInput || !recipientAddr || countdown > 0 || busy}
              onClick={handleUnshield}
            >
              {countdown > 0
                ? `Waiting Privacy Delay (${countdown}s)...`
                : !circuitReady
                ? 'Loading ZK Circuit...'
                : busy
                ? 'Generating Proof on Pi 4...'
                : 'Prove & Relay Anonymous Withdrawal'}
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
          </div>
        )}
      </main>
    </div>
  );
}
