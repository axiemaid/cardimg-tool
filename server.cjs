#!/usr/bin/env node
/**
 * cardimg-tool dashboard — minimalist web UI
 * Port 3090
 *
 * Entry rows: paste a txid OR pick a file. Start with 4, add more as needed.
 * Upload pending files, then create CARDSET from ordered txid list.
 */

const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')

const HOME = process.env.HOME || '/root'
const PORT = 3090
const WALLET = path.join(HOME, '.openclaw', 'cardimg-explorer-wallet.json')
const SPENT_OUTPOINTS_PATH = path.join(HOME, '.openclaw', 'cardimg-tool', 'spent-outpoints.json')

let protocolPrefix = 'CARDIMG'
let cardsetTxid = null

// --- Persistent spent-outpoints (survives across requests) ---
const spentOutpoints = new Set()
try {
  const saved = JSON.parse(fs.readFileSync(SPENT_OUTPOINTS_PATH, 'utf8'))
  if (Array.isArray(saved)) saved.forEach(o => spentOutpoints.add(o))
} catch {}

function saveSpentOutpoints() {
  try { fs.writeFileSync(SPENT_OUTPOINTS_PATH, JSON.stringify([...spentOutpoints])) } catch {}
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }

function formatBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

// --- Upload a file to BSV ---
async function uploadFile(filePath, prefix, spentOutpoints) {
  const imageBuf = fs.readFileSync(filePath)
  const hash = sha256(imageBuf)

  if (prefix === 'CARDIMG') {
    const { uploadCardImg } = require(path.join(HOME, '.openclaw', 'cardimg-upload', 'lib', 'cardimg.js'))
    const result = await uploadCardImg(filePath, WALLET, { spentOutpoints })
    return { txid: result.txid, hash, size: result.size }
  }

  // Custom prefix (ROU, CORNER, etc.)
  const bsv = require('bsv')
  const SATS_PER_BYTE = 0.1
  const WoC_API = 'https://api.whatsonchain.com/v1/bsv/main'

  const wdata = JSON.parse(fs.readFileSync(WALLET, 'utf8'))
  const priv = bsv.PrivateKey.fromWIF(wdata.wif)
  const addr = bsv.Address.fromString(wdata.address)

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
  async function fetchRetry(url, opts = {}) {
    for (let i = 0; i <= 5; i++) {
      const res = await fetch(url, opts)
      if (res.ok) return res
      if (res.status !== 429 || i === 5) return res
      const wait = Math.pow(2, i) * 1000 + Math.random() * 500
      console.log(`WoC ${res.status}, retrying in ${Math.round(wait)}ms (attempt ${i+1}/5)...`)
      await sleep(wait)
    }
    return fetch(url, opts)
  }

  const res = await fetchRetry(`${WoC_API}/address/${addr.toString()}/unspent`)
  if (!res.ok) throw new Error(`WoC UTXO error: ${res.status}`)
  const data = await res.json()
  const utxos = data
    .filter(u => u.value > 1000)
    .filter(u => !u.isSpentInMempoolTx)
    .filter(u => !spentOutpoints.has(u.tx_hash + ':' + u.tx_pos))
    .sort((a, b) => b.value - a.value)
    .map(u => ({ txid: u.tx_hash, vout: u.tx_pos, satoshis: u.value }))

  if (utxos.length === 0) throw new Error(`No UTXOs for ${addr}`)

  const PREFIX_BUF = Buffer.from(prefix)
  let txid = null
  let lastError = null

  for (const u of utxos) {
    const outpoint = u.txid + ':' + u.vout
    if (spentOutpoints.has(outpoint)) continue
    try {
      const tx = new bsv.Transaction()
      tx.from({ txId: u.txid, outputIndex: u.vout, script: bsv.Script.buildPublicKeyHashOut(addr).toHex(), satoshis: u.satoshis })
      const script = bsv.Script.buildSafeDataOut([PREFIX_BUF, imageBuf])
      tx.addOutput(new bsv.Transaction.Output({ script, satoshis: 0 }))
      tx.change(addr)
      tx.sign(priv)
      const txSize = tx.serialize().length / 2
      const fee = Math.ceil(txSize * SATS_PER_BYTE)
      const change = u.satoshis - fee
      if (change > 546) { tx.outputs[tx.outputs.length - 1].satoshis = change; tx.sign(priv) }
      else { tx.outputs.pop(); tx.sign(priv) }
      const bres = await fetchRetry(`${WoC_API}/tx/raw`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ txhex: tx.serialize() }) })
      if (!bres.ok) { const t = await bres.text(); throw new Error(`Broadcast: ${bres.status} - ${t}`) }
      const raw = await bres.text()
      txid = raw.trim().replace(/^["']+|["']+$/g, '')
      spentOutpoints.add(outpoint)
      lastError = null
      break
    } catch (e) {
      if (e.message.includes('txn-mempool-conflict') || e.message.includes('258') || e.message.includes('Missing inputs') || e.message.includes('already in the mempool') || e.message.includes('txn-already-known')) {
        spentOutpoints.add(outpoint); lastError = e; continue
      }
      throw e
    }
  }
  if (!txid) throw lastError || new Error('All UTXOs failed')
  return { txid, hash, size: imageBuf.length }
}

async function bindCardSet(txids, spentOutpoints) {
  const { bindCardImages } = require(path.join(HOME, '.openclaw', 'cardimg-bind', 'lib', 'cardimg-bind.js'))
  return bindCardImages(txids, WALLET, { spentOutpoints })
}

// --- Server ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)

  if (url.pathname === '/api/state') {
    return json(res, { protocolPrefix, cardsetTxid })
  }

  if (url.pathname === '/api/prefix' && req.method === 'POST') {
    const body = await readBody(req)
    protocolPrefix = (body.prefix || 'CARDIMG').toUpperCase()
    return json(res, { ok: true, prefix: protocolPrefix })
  }

  // Upload a single file → returns txid
  if (url.pathname === '/api/upload-file' && req.method === 'POST') {
    const body = await readBody(req)
    const prefix = (body.prefix || 'CARDIMG').toUpperCase()
    const name = body.name || 'image'
    if (!body.data) return json(res, { ok: false, error: 'No image data' })
    try {
      const os = require('os')
      const { execSync } = require('child_process')
      const tmpDir = os.tmpdir()
      const ts = Date.now()
      const rawExt = name.match(/\.[^.]+$/)?.[0] || '.bin'
      const rawPath = path.join(tmpDir, 'cardimg-tool-' + ts + '-raw' + rawExt)
      const jpgPath = path.join(tmpDir, 'cardimg-tool-' + ts + '.jpg')

      // Write raw uploaded bytes
      const imageBuf = Buffer.from(body.data, 'base64')
      fs.writeFileSync(rawPath, imageBuf)

      // Convert to JPEG q90, no resize — full scan resolution preserved
      const QUALITY = 90

      // Check if source is already a JPEG — if so, use as-is
      const isAlreadyJpeg = /^\xff\xd8\xff/.test(imageBuf)
      const srcKB = imageBuf.length / 1024

      if (isAlreadyJpeg) {
        // Already JPEG — use as-is
        fs.renameSync(rawPath, jpgPath)
        console.log('[upload] ' + name + ': ' + srcKB.toFixed(0) + 'KB (already JPEG, no re-encode)')
      } else {
        // Re-encode to JPEG q90 via PIL, no resize
        const helperScript = path.join(tmpDir, 'cardimg-tool-encode-' + ts + '.py')
        fs.writeFileSync(helperScript, [
          'from PIL import Image',
          `img = Image.open(${JSON.stringify(rawPath)}).convert('RGB')`,
          `img.save(${JSON.stringify(jpgPath)}, quality=${QUALITY})`,
        ].join('\n'))
        try {
          execSync(`python3 ${JSON.stringify(helperScript)}`, { timeout: 30000 })
        } catch (e) {
          // PIL failed — try sips as fallback
          try {
            execSync('sips -s format jpeg -s formatOptions ' + QUALITY + ' ' + JSON.stringify(rawPath) + ' --out ' + JSON.stringify(jpgPath), { timeout: 30000 })
          } catch (e2) {
            // Both failed — use raw file as-is
            fs.renameSync(rawPath, jpgPath)
          }
        }
      }

      // Clean up raw file and helper script
      try { fs.unlinkSync(rawPath) } catch {}
      try { fs.unlinkSync(path.join(os.tmpdir(), 'cardimg-tool-encode-' + ts + '.py')) } catch {}

      const jpgBuf = fs.readFileSync(jpgPath)
      const origKB = (imageBuf.length / 1024).toFixed(0)
      const jpgKB = (jpgBuf.length / 1024).toFixed(0)
      console.log('[upload] ' + name + ': ' + origKB + 'KB -> ' + jpgKB + 'KB JPEG q' + QUALITY + ' (full res)')

      const result = await uploadFile(jpgPath, prefix, spentOutpoints)
      saveSpentOutpoints()

      // Clean up
      try { fs.unlinkSync(jpgPath) } catch {}

      return json(res, { ok: true, txid: result.txid, name, size: result.size, origSize: imageBuf.length, jpgSize: jpgBuf.length })
    } catch (e) {
      return json(res, { ok: false, error: e.message })
    }
  }

  // Create CARDSET from ordered txid list
  if (url.pathname === '/api/cardset' && req.method === 'POST') {
    const body = await readBody(req)
    const txids = (body.txids || []).filter(Boolean)
    const cardName = body.card || ''
    const version = body.version || ''
    if (txids.length < 2) return json(res, { ok: false, error: 'Need at least 2 txids' })
    try {
      const result = await bindCardSet(txids, spentOutpoints)
      saveSpentOutpoints()
      cardsetTxid = result.txid

      // Auto-append to ledger
      const LEDGER_PATH = path.join(process.env.HOME, '.openclaw/c20-scans/ledger.json')
      try {
        let ledger = []
        if (fs.existsSync(LEDGER_PATH)) {
          ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'))
        }
        const members = txids.map((txid, i) => ({
          role: i === 0 ? 'front' : i === 1 ? 'back' : 'sup-' + (i - 1),
          txid
        }))
        ledger.push({
          card: cardName,
          version: version,
          cardset_txid: result.txid,
          members,
          fee: result.fee,
          created_at: new Date().toISOString()
        })
        fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2) + '\n')
        console.log('[ledger] Appended to', LEDGER_PATH)
      } catch (e) {
        console.error('[ledger] Failed to write:', e.message)
      }

      return json(res, { ok: true, txid: result.txid, fee: result.fee, count: txids.length })
    } catch (e) {
      return json(res, { ok: false, error: e.message })
    }
  }

  if (url.pathname === '/api/reset') {
    cardsetTxid = null
    return json(res, { ok: true })
  }

  // Serve UI
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(HTML())
    return
  }

  res.writeHead(404)
  res.end('Not found')
})

function json(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())) }
      catch { resolve({}) }
    })
  })
}

function HTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CARDSET Builder</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #0a0a0a; color: #e0e0e0; min-height: 100vh; }
  .container { max-width: 700px; margin: 0 auto; padding: 20px; }
  h1 { font-size: 1.3rem; font-weight: 600; margin-bottom: 2px; }
  .subtitle { color: #555; font-size: 0.8rem; margin-bottom: 18px; }
  .topbar { display: flex; gap: 10px; align-items: center; margin-bottom: 16px; }
  .topbar label { font-size: 0.8rem; color: #888; }
  .topbar select { background: #1a1a1a; border: 1px solid #333; color: #e0e0e0; padding: 5px 8px; border-radius: 4px; font-size: 0.85rem; }

  .rows { margin-bottom: 12px; }
  .row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .row-pos { font-size: 0.75rem; color: #555; width: 30px; text-align: right; flex-shrink: 0; }
  .row-role { font-size: 0.7rem; color: #444; width: 45px; flex-shrink: 0; text-transform: uppercase; }
  .row-prefix { background: #1a1a1a; border: 1px solid #333; color: #e0e0e0; padding: 6px 4px; border-radius: 4px; font-size: 0.75rem; flex-shrink: 0; width: 90px; }
  .row-input { flex: 1; background: #141414; border: 1px solid #222; color: #e0e0e0; padding: 7px 10px; border-radius: 4px; font-size: 0.82rem; font-family: monospace; }
  .row-input:focus { border-color: #1a6b1a; outline: none; }
  .row-input::placeholder { color: #333; }
  .row-file { display: none; }
  .row-filebtn { background: #1a1a1a; border: 1px solid #333; color: #888; padding: 6px 10px; border-radius: 4px; cursor: pointer; font-size: 0.75rem; flex-shrink: 0; }
  .row-filebtn:hover { border-color: #444; color: #ccc; }
  .row-status { font-size: 0.7rem; width: 18px; text-align: center; flex-shrink: 0; }
  .row-rm { background: none; border: none; color: #333; cursor: pointer; font-size: 0.9rem; padding: 0 2px; flex-shrink: 0; }
  .row-rm:hover { color: #a44; }
  .row-file-name { font-size: 0.72rem; color: #4a8ac4; margin-left: 78px; margin-bottom: 4px; word-break: break-all; }

  .add-more { background: none; border: 1px dashed #333; color: #555; padding: 8px; border-radius: 4px; cursor: pointer; font-size: 0.82rem; width: 100%; margin-bottom: 16px; }
  .add-more:hover { border-color: #444; color: #888; }

  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
  .btn { background: #2a2a2a; border: 1px solid #333; color: #e0e0e0; padding: 8px 16px; border-radius: 4px; cursor: pointer; font-size: 0.85rem; }
  .btn:hover { background: #333; border-color: #444; }
  .btn-primary { background: #1a6b1a; border-color: #2a8a2a; }
  .btn-primary:hover { background: #2a8a2a; }
  .btn-danger { background: #6b1a1a; border-color: #8a2a2a; }
  .btn-danger:hover { background: #8a2a2a; }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }

  .result { padding: 14px 16px; background: #141414; border-radius: 8px; margin-bottom: 16px; font-size: 0.82rem; white-space: pre-wrap; word-break: break-all; display: none; }
  .result.show { display: block; }
  .result-ok { border-left: 3px solid #2a8a2a; }
  .result-err { border-left: 3px solid #8a2a2a; }
  .result-info { border-left: 3px solid #4a8ac4; }
  .result a { color: #4a8ac4; text-decoration: none; }
  .result a:hover { text-decoration: underline; }
  .footer { text-align: center; color: #333; font-size: 0.72rem; padding: 16px 0; }
</style>
</head>
<body>
<div class="container">
  <h1>CARDSET Builder</h1>
  <div class="subtitle">Add txids or files for each card side, then create CARDSET<br>Image processing: JPEG q90, full resolution (PIL)</div>

  <div class="rows" id="rows"></div>

  <div style="margin:10px 0;display:flex;gap:10px;align-items:center;">
    <label>Card: <input id="card-name" placeholder="c20" style="width:80px;padding:4px 8px;background:#222;color:#eee;border:1px solid #444;border-radius:4px;"></label>
    <label>Version: <input id="card-version" placeholder="1" style="width:50px;padding:4px 8px;background:#222;color:#eee;border:1px solid #444;border-radius:4px;"></label>
  </div>

  <button class="add-more" onclick="addRow()">+ Add another field</button>

  <div class="actions">
    <button class="btn btn-primary" id="btnBuild" onclick="buildCardset()">Create CARDSET</button>
    <button class="btn" onclick="showSummary()">Summary</button>
    <button class="btn btn-danger" onclick="resetAll()">Reset</button>
  </div>

  <div class="result" id="result"></div>
  <div class="footer">cardimg-tool · port ${PORT}</div>
</div>

<script>
let rowCount = 0;

function roleLabel(i) {
  if (i === 0) return 'front';
  if (i === 1) return 'back';
  return 'sup-' + (i - 1);
}

function addRow() {
  rowCount++;
  const idx = rowCount - 1;
  const rows = document.getElementById('rows');
  const row = document.createElement('div');
  row.dataset.idx = idx;
  row.innerHTML = \`
    <div class="row">
      <span class="row-pos">\${idx}</span>
      <span class="row-role">\${roleLabel(idx)}</span>
      <select class="row-prefix" id="prefix-\${idx}">
        <option value="CARDIMG">CARDIMG</option>
        <option value="ROU">ROU</option>
        <option value="CORNER">CORNER</option>
      </select>
      <input type="text" class="row-input" placeholder="Paste txid or pick file →" oninput="onInput(\${idx})">
      <label class="row-filebtn">File<input type="file" class="row-file" accept="image/*" onchange="onFile(\${idx}, this)\"></label>
      <span class="row-status" id="status-\${idx}"></span>
      <button class="row-rm" onclick="removeRow(\${idx})">✕</button>
    </div>
    <div class="row-file-name" id="fname-\${idx}"></div>
  \`;
  rows.appendChild(row);
}

function removeRow(idx) {
  const row = document.querySelector('[data-idx="' + idx + '"]');
  if (row) row.remove();
}

function onInput(idx) {
  const s = document.getElementById('status-' + idx);
  if (s) s.textContent = '';
}

function onFile(idx, input) {
  const file = input.files[0];
  if (!file) return;
  const nameEl = document.getElementById('fname-' + idx);
  const status = document.getElementById('status-' + idx);
  if (status) status.textContent = '';
  const reader = new FileReader();
  reader.onload = () => {
    const b64 = reader.result.split(',')[1];
    const row = document.querySelector('[data-idx="' + idx + '"]');
    if (row) {
      row.dataset.fileName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
      row._b64 = b64;
    }
    const kb = (file.size / 1024).toFixed(0);
    if (nameEl) nameEl.textContent = file.name + ' (' + kb + 'KB → server converts)';
  };
  reader.readAsDataURL(file);
}
function getRows() {
  const rows = [];
  document.querySelectorAll('[data-idx]').forEach(el => {
    const idx = parseInt(el.dataset.idx);
    const input = el.querySelector('.row-input');
    const txid = input ? input.value.trim() : '';
    const prefixSel = el.querySelector('.row-prefix');
    const prefix = prefixSel ? prefixSel.value : 'CARDIMG';
    const fileName = el.dataset.fileName || '';
    const b64 = el._b64 || null;
    rows.push({ idx, txid, b64, fileName, prefix });
  });
  return rows;
}

function showResult(html, type) {
  const el = document.getElementById('result');
  el.className = 'result show result-' + (type || 'info');
  el.innerHTML = html;
}

async function api(path, body) {
  const opts = body ? { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) } : {};
  const r = await fetch('/api' + path, opts);
  return r.json();
}

async function buildCardset() {
  const rows = getRows();
  if (rows.length < 2) { showResult('Need at least 2 entries.', 'err'); return; }

  // Collect txids — upload files where needed
  const txids = [];
  const spentOutpoints = new Set();
  let uploading = false;

  document.getElementById('btnBuild').disabled = true;

  for (const row of rows) {
    if (row.txid) {
      // Direct txid
      txids.push(row.txid);
      const s = document.getElementById('status-' + row.idx);
      if (s) { s.textContent = '✓'; s.style.color = '#4a4'; }
    } else if (row.b64) {
      // Already converted to JPEG q90 — just upload
      uploading = true;
      const s = document.getElementById('status-' + row.idx);
      if (s) { s.textContent = '⏳'; s.style.color = '#6ba6ff'; }
      try {
        const r = await api('/upload-file', { data: row.b64, name: row.fileName, prefix: row.prefix });
        if (r.ok) {
          txids.push(r.txid);
          if (s) { s.textContent = '✓'; s.style.color = '#4a4'; }
          const nameEl = document.getElementById('fname-' + row.idx);
          if (nameEl) nameEl.innerHTML = '✓ <a href="https://whatsonchain.com/tx/' + r.txid + '" target="_blank">' + r.txid.slice(0,20) + '...</a>';
        } else {
          if (s) { s.textContent = '✗'; s.style.color = '#a44'; }
          showResult('Upload failed for ' + row.fileName + ': ' + r.error, 'err');
          document.getElementById('btnBuild').disabled = false;
          return;
        }
      } catch(e) {
        if (s) { s.textContent = '✗'; s.style.color = '#a44'; }
        showResult('Error uploading ' + row.fileName + ': ' + e.message, 'err');
        document.getElementById('btnBuild').disabled = false;
        return;
      }
    } else {
      // Empty row — skip it
      continue;
    }
  }

  // Now create CARDSET
  showResult('Creating CARDSET with ' + txids.length + ' txids...', 'info');
  try {
    const r = await api('/cardset', { 
      txids,
      card: document.getElementById('card-name').value.trim(),
      version: document.getElementById('card-version').value.trim()
    });
    if (r.ok) {
      let msg = '<b>CARDSET created!</b><br><br>';
      msg += 'TXID: <a href="https://whatsonchain.com/tx/' + r.txid + '" target="_blank">' + r.txid + '</a><br>';
      msg += 'Fee: ' + r.fee + ' sats<br>';
      msg += 'Images bound: ' + r.count + '<br><br>';
      msg += '<b>Members:</b><br>';
      txids.forEach((txid, i) => {
        const role = i === 0 ? 'front' : i === 1 ? 'back' : 'sup-' + (i-1);
        msg += '[' + i + '] ' + role + ': <a href="https://whatsonchain.com/tx/' + txid + '" target="_blank">' + txid.slice(0,20) + '...</a><br>';
      });
      showResult(msg, 'ok');
    } else {
      showResult('CARDSET failed: ' + (r.error || 'unknown'), 'err');
    }
  } catch(e) {
    showResult('Error: ' + e.message, 'err');
  }
  document.getElementById('btnBuild').disabled = false;
}

async function showSummary() {
  const rows = getRows();
  let html = '<b>CARDSET Summary</b><br><br>';
  html += 'Date: ' + new Date().toISOString() + '<br>';
  html += 'Date: ' + new Date().toISOString() + '<br><br>';
  html += '<b>Members:</b><br>';
  rows.forEach((row, i) => {
    const role = i === 0 ? 'front' : i === 1 ? 'back' : 'sup-' + (i-1);
    const val = row.txid || row.fileName || '(empty)';
    html += '[' + i + '] ' + role + ' (' + row.prefix + '): ' + val + '<br>';
  });
  if (rows.length >= 2) {
    html += '<br>Ready to create CARDSET with ' + rows.length + ' members.';
  } else {
    html += '<br>Need at least 2 entries.';
  }
  showResult(html, 'info');
}

function resetAll() {
  if (!confirm('Reset all fields?')) return;
  document.getElementById('rows').innerHTML = '';
  document.getElementById('result').className = 'result';
  rowCount = 0;
  for (let i = 0; i < 4; i++) addRow();
  api('/reset');
}

// Init
for (let i = 0; i < 4; i++) addRow();
</script>
</body>
</html>`;
}

server.listen(PORT, () => {
  console.log(`cardimg-tool dashboard running at http://localhost:${PORT}`)
})
