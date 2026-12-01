import React, { useEffect, useState } from 'react';

export interface NoteInspectorProps {
  decryptNoteFn: (encObj: any, passphrase: string) => Promise<any>;
  connectedAddress?: string;
  relayerAddress?: string;
}

interface InspectedResult {
  fileName: string;
  tier: string;
  denominationMina: number;
  depositStatus: string;
  leafIndex: number | null;
  anonymitySetSize: number;
  spent: boolean;
  error?: string;
}

export default function NoteInspector({
  decryptNoteFn,
  connectedAddress,
  relayerAddress,
}: NoteInspectorProps) {
  const [passphrase, setPassphrase] = useState('');
  const [recipientCheck, setRecipientCheck] = useState('');
  const [results, setResults] = useState<InspectedResult[]>([]);
  const [checking, setChecking] = useState(false);
  const [fetchedRelayer, setFetchedRelayer] = useState('');

  useEffect(() => {
    if (relayerAddress) return;
    fetch('/api/info')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.relayerAddress) setFetchedRelayer(d.relayerAddress);
      })
      .catch(() => {});
  }, [relayerAddress]);

  const handleFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setChecking(true);
    const out: InspectedResult[] = [];

    for (const file of files) {
      try {
        const raw = JSON.parse(await file.text());
        let note = raw;
        if (raw.encrypted) {
          if (!passphrase) {
            throw new Error('Encrypted note — enter passphrase above and re-select file');
          }
          note = await decryptNoteFn(raw, passphrase);
        }

        const res = await fetch('/api/inspect-note', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Inspection failed');

        out.push({
          fileName: file.name,
          tier: data.tier,
          denominationMina: data.denominationMina,
          depositStatus: data.depositStatus,
          leafIndex: data.leafIndex,
          anonymitySetSize: data.anonymitySetSize,
          spent: data.spent,
        });
      } catch (err: any) {
        out.push({
          fileName: file.name,
          tier: '?',
          denominationMina: 0,
          depositStatus: 'error',
          leafIndex: null,
          anonymitySetSize: 0,
          spent: false,
          error: err?.message || 'Invalid note file',
        });
      }
    }

    setResults(out);
    setChecking(false);
    e.target.value = '';
  };

  const trimmedRecipient = recipientCheck.trim();
  const matchesConnected =
    trimmedRecipient &&
    connectedAddress &&
    trimmedRecipient.toLowerCase() === connectedAddress.toLowerCase();
  const matchesRelayer =
    trimmedRecipient &&
    (relayerAddress || fetchedRelayer) &&
    trimmedRecipient.toLowerCase() === (relayerAddress || fetchedRelayer).toLowerCase();

  return (
    <div
      style={{
        marginTop: '1.5rem',
        padding: '1.25rem',
        borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.12)',
        background: 'rgba(15, 23, 42, 0.55)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
        <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Offline Note Status &amp; Self-Linkage Inspector</h3>
        <span style={{ fontSize: '0.78rem', opacity: 0.75 }}>Zero-proof local check · No on-chain leak</span>
      </div>

      <div style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        <div>
          <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.25rem', opacity: 0.85 }}>
            Passphrase (only if inspecting .enc.json notes)
          </label>
          <input
            type="password"
            autoComplete="new-password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="Leave blank for plain .json notes"
            style={{ width: '100%', padding: '0.5rem', borderRadius: '8px' }}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.25rem', opacity: 0.85 }}>
            Select Note File(s) (.json or .enc.json)
          </label>
          <input
            type="file"
            accept=".json"
            multiple
            onChange={handleFiles}
            disabled={checking}
            style={{ width: '100%', padding: '0.4rem' }}
          />
        </div>
      </div>

      <div style={{ marginTop: '0.75rem' }}>
        <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.25rem', opacity: 0.85 }}>
          Optional Recipient Self-Linkage Check (B62q...)
        </label>
        <input
          type="text"
          value={recipientCheck}
          onChange={(e) => setRecipientCheck(e.target.value)}
          placeholder="Paste planned withdrawal address to check for self-linkage"
          style={{ width: '100%', padding: '0.5rem', borderRadius: '8px' }}
        />
        {matchesConnected && (
          <div style={{ color: '#f87171', fontSize: '0.82rem', marginTop: '0.35rem' }}>
            Warning: This address matches your currently connected Auro Wallet — withdrawing here links your deposit and payout!
          </div>
        )}
        {matchesRelayer && (
          <div style={{ color: '#fbbf24', fontSize: '0.82rem', marginTop: '0.35rem' }}>
            Warning: This address matches your Pi relayer fee-payer wallet.
          </div>
        )}
      </div>

      {results.length > 0 && (
        <div style={{ marginTop: '1rem', display: 'grid', gap: '0.5rem' }}>
          {results.map((r, idx) => (
            <div
              key={idx}
              style={{
                padding: '0.65rem 0.85rem',
                borderRadius: '8px',
                background: 'rgba(30, 41, 59, 0.7)',
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.5rem',
                fontSize: '0.86rem',
              }}
            >
              <div>
                <strong>{r.fileName}</strong>{' '}
                {!r.error && (
                  <span style={{ opacity: 0.8 }}>
                    · {r.denominationMina} MINA Pool · Leaf #{r.leafIndex ?? '?'} · Crowd: {r.anonymitySetSize} deposit(s)
                  </span>
                )}
                {r.error && <span style={{ color: '#f87171' }}> — {r.error}</span>}
              </div>

              {!r.error && (
                <span
                  style={{
                    padding: '0.2rem 0.6rem',
                    borderRadius: '999px',
                    fontWeight: 600,
                    fontSize: '0.78rem',
                    background: r.spent
                      ? 'rgba(239, 68, 68, 0.2)'
                      : r.depositStatus === 'confirmed'
                      ? 'rgba(34, 197, 94, 0.2)'
                      : 'rgba(234, 179, 8, 0.2)',
                    color: r.spent
                      ? '#fca5a5'
                      : r.depositStatus === 'confirmed'
                      ? '#86efac'
                      : '#fde047',
                  }}
                >
                  {r.spent
                    ? 'ALREADY SPENT'
                    : r.depositStatus === 'confirmed'
                    ? 'UNSPENT · READY'
                    : r.depositStatus.toUpperCase()}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
