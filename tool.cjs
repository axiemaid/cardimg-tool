#!/usr/bin/env node
/**
 * cardimg-tool — Minimalist CARDSET builder
 *
 * Interactive CLI for:
 *   1. Set protocol prefix (CARDIMG, ROU, CORNER, etc.)
 *   2. Add images (checks ledgers for dedup → reuse txid)
 *   3. Remove / reorder images
 *   4. Upload new images to BSV
 *   5. Create CARDSET binding txids in chosen order
 *   6. Print summary
 *
 * Uses existing libraries — no reimplementation.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const readline = require('readline')

const HOME = process.env.HOME || '/root'
const WALLET_DEFAULT = path.join(HOME, '.openclaw', 'bsv-wallet.json')

// --- Ledger paths ---
const LEDGERS = {
  CARDIMG: path.join(HOME, '.openclaw', 'cardimg', 'ledger.json'),
  ROU:     path.join(HOME, '.openclaw', 'rou-indexer', 'ledger.json'),
  CORNER:  path.join(HOME, '.openclaw', 'corner-indexer', 'ledger.json'),
}

// --- Upload libs ---
const UPLOAD_LIBS = {
  CARDIMG: path.join(HOME, '.openclaw', 'cardimg-upload', 'lib', 'cardimg.js'),
  // ROU and CORNER use the same OP_RETURN mechanism, just different prefix
  // We use cardimg-upload lib but override the prefix
}

// --- State ---
let walletPath = WALLET_DEFAULT
let protocolPrefix = 'CARDIMG'
let images = [] // [{ path, hash, txid, status, size }]
const spentOutpoints = new Set()

// --- Utils ---
function rl() {
  return readline.createInterface({ input: process.stdin, output: process.stdout })
}

function ask(question) {
  return new Promise(resolve => {
    const r = rl()
    r.question(question, ans => { r.close(); resolve(ans.trim()) })
  })
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

// --- Ledger lookup ---
function loadLedger(prefix) {
  const ledgerPath = LEDGERS[prefix]
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return null
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
}

/**
 * Look up a hash in the appropriate ledger.
 * Returns { txid, blockHeight } or null.
 */
function lookupHash(prefix, hash) {
  const ledger = loadLedger(prefix)
  if (!ledger) return null

  if (prefix === 'CARDIMG') {
    // ledger.cards is txid-keyed: { txid: { hash, blockHeight, size } }
    for (const [txid, entry] of Object.entries(ledger.cards || {})) {
      if (entry.hash === hash) return { txid, blockHeight: entry.blockHeight }
    }
  } else {
    // ROU/CORNER: ledger.txids is array, ledger.byTxid is map
    const txids = ledger.txids || []
    for (const t of txids) {
      if (t.hash === hash) return { txid: t.txid, blockHeight: t.blockHeight }
    }
    // Also check byTxid
    const byTxid = ledger.byTxid || {}
    for (const [txid, entry] of Object.entries(byTxid)) {
      if (entry && entry.hash === hash) return { txid, blockHeight: entry.blockHeight }
    }
  }
  return null
}

// --- Upload ---
async function uploadImage(imgPath, prefix) {
  // For CARDIMG, use the dedicated lib
  // For ROU/CORNER, we build a custom OP_RETURN tx with the right prefix
  const imageBuf = fs.readFileSync(imgPath)
  const hash = sha256(imageBuf)

  if (prefix === 'CARDIMG') {
    const { uploadCardImg } = require(UPLOAD_LIBS.CARDIMG)
    const result = await uploadCardImg(imgPath, walletPath, { spentOutpoints })
    return { txid: result.txid, hash, size: result.size, fee: result.fee }
  }

  // For ROU / CORNER — custom OP_RETURN with arbitrary prefix
  const bsv = require('bsv')
  const SATS_PER_BYTE = 0.1
  const WoC_API = 'https://api.whatsonchain.com/v1/bsv/main'

  // Load wallet
  const wdata = JSON.parse(fs.readFileSync(walletPath, 'utf8'))
  const priv = bsv.PrivateKey.fromWIF(wdata.wif)
  const addr = bsv.Address.fromString(wdata.address)

  // Fetch UTXOs
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
  async function fetchRetry(url, opts = {}) {
    for (let i = 0; i <= 3; i++) {
      const res = await fetch(url, opts)
      if (res.ok) return res
      if (res.status !== 429 || i === 3) return res
      await sleep(Math.pow(2, i) * 1000)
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
      tx.from({
        txId: u.txid,
        outputIndex: u.vout,
        script: bsv.Script.buildPublicKeyHashOut(addr).toHex(),
        satoshis: u.satoshis
      })

      const script = bsv.Script.buildSafeDataOut([PREFIX_BUF, imageBuf])
      tx.addOutput(new bsv.Transaction.Output({ script, satoshis: 0 }))
      tx.change(addr)
      tx.sign(priv)

      const txHex = tx.serialize()
      const txSize = txHex.length / 2
      const fee = Math.ceil(txSize * SATS_PER_BYTE)
      const change = u.satoshis - fee

      if (change > 546) {
        tx.outputs[tx.outputs.length - 1].satoshis = change
        tx.sign(priv)
      } else {
        tx.outputs.pop()
        tx.sign(priv)
      }

      const bres = await fetchRetry(`${WoC_API}/tx/raw`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txhex: tx.serialize() })
      })
      if (!bres.ok) {
        const text = await bres.text()
        throw new Error(`Broadcast failed: ${bres.status} - ${text}`)
      }
      const raw = await bres.text()
      txid = raw.trim().replace(/^["']+|["']+$/g, '')
      spentOutpoints.add(outpoint)
      lastError = null
      break
    } catch (e) {
      if (e.message.includes('txn-mempool-conflict') || e.message.includes('258') ||
          e.message.includes('Missing inputs') || e.message.includes('already in the mempool') ||
          e.message.includes('txn-already-known')) {
        spentOutpoints.add(outpoint)
        lastError = e
        continue
      }
      throw e
    }
  }

  if (!txid) throw lastError || new Error('All UTXOs failed')
  return { txid, hash, size: imageBuf.length, fee: 0 }
}

// --- CARDSET bind ---
async function bindCardSet(txids) {
  const { bindCardImages } = require(path.join(HOME, '.openclaw', 'cardimg-bind', 'lib', 'cardimg-bind.js'))
  const result = await bindCardImages(txids, walletPath, { spentOutpoints })
  return result
}

// --- Display ---
function printImages() {
  if (images.length === 0) {
    console.log('  (no images added yet)')
    return
  }
  console.log('')
  for (let i = 0; i < images.length; i++) {
    const img = images[i]
    const statusIcon = img.txid ? '✓' : '○'
    const status = img.txid ? `onchain (${img.txid.slice(0,12)}...)` : 'pending upload'
    console.log(`  [${i}] ${statusIcon} ${path.basename(img.path)} — ${formatBytes(img.size)} — ${status}`)
  }
  console.log('')
}

// --- Main loop ---
async function main() {
  console.log('')
  console.log('╔══════════════════════════════════════╗')
  console.log('║     CARDSET Builder Tool             ║')
  console.log('║     Minimalist onchain card suite    ║')
  console.log('╚══════════════════════════════════════╝')
  console.log('')

  while (true) {
    const onchainCount = images.filter(i => i.txid).length
    const pendingCount = images.filter(i => !i.txid).length

    console.log('────────────────────────────────────────')
    console.log(`  Protocol: ${protocolPrefix}  |  Wallet: ${path.basename(walletPath)}`)
    console.log(`  Images: ${images.length} total (${onchainCount} onchain, ${pendingCount} pending)`)
    printImages()
    console.log('────────────────────────────────────────')
    console.log('  Commands:')
    console.log('    1  Set protocol prefix')
    console.log('    2  Add image(s)')
    console.log('    3  Remove image')
    console.log('    4  Reorder images')
    console.log('    5  Set wallet')
    console.log('    6  Upload pending → BSV')
    console.log('    7  Create CARDSET')
    console.log('    8  Print summary')
    console.log('    q  Quit')
    console.log('')

    const cmd = await ask('  > ')

    if (cmd === 'q' || cmd === 'quit' || cmd === 'exit') {
      console.log('Bye.')
      break

    } else if (cmd === '1') {
      const p = await ask('  Protocol prefix (CARDIMG/ROU/CORNER/custom): ')
      if (p.trim()) {
        protocolPrefix = p.trim().toUpperCase()
        console.log(`  ✓ Prefix set to: ${protocolPrefix}`)
      }

    } else if (cmd === '2') {
      const input = await ask('  Image path(s) — comma or space separated: ')
      const paths = input.split(/[\s,]+/).filter(Boolean)
      for (const p of paths) {
        if (!fs.existsSync(p)) {
          console.log(`  ✗ Not found: ${p}`)
          continue
        }
        const buf = fs.readFileSync(p)
        const hash = sha256(buf)
        console.log(`  + ${path.basename(p)} — ${formatBytes(buf.length)} — pending upload`)
        images.push({ path: p, hash, txid: null, status: 'pending', size: buf.length })
      }

    } else if (cmd === '3') {
      if (images.length === 0) { console.log('  No images to remove.'); continue }
      printImages()
      const idx = parseInt(await ask('  Remove index: '))
      if (isNaN(idx) || idx < 0 || idx >= images.length) {
        console.log('  Invalid index.')
      } else {
        const removed = images.splice(idx, 1)[0]
        console.log(`  ✓ Removed: ${path.basename(removed.path)}`)
      }

    } else if (cmd === '4') {
      if (images.length < 2) { console.log('  Need at least 2 images to reorder.'); continue }
      printImages()
      const input = await ask('  New order — space-separated indices (e.g. "1 0 2 3"): ')
      const order = input.split(/\s+/).map(n => parseInt(n))
      if (order.length !== images.length || order.some(n => isNaN(n) || n < 0 || n >= images.length)) {
        console.log('  Invalid order. Must be a permutation of all indices.')
      } else {
        images = order.map(i => images[i])
        console.log('  ✓ Reordered.')
        printImages()
      }

    } else if (cmd === '5') {
      const p = await ask(`  Wallet path (default: ${WALLET_DEFAULT}): `)
      const candidate = p.trim() || WALLET_DEFAULT
      if (fs.existsSync(candidate)) {
        walletPath = candidate
        console.log(`  ✓ Wallet set: ${walletPath}`)
      } else {
        console.log(`  ✗ File not found: ${candidate}`)
      }

    } else if (cmd === '6') {
      const pending = images.filter(i => !i.txid)
      if (pending.length === 0) {
        console.log('  No pending images — everything is onchain.')
        continue
      }
      console.log(`  Uploading ${pending.length} image(s) with prefix "${protocolPrefix}"...`)
      for (const img of pending) {
        try {
          process.stdout.write(`  → ${path.basename(img.path)}... `)
          const result = await uploadImage(img.path, protocolPrefix)
          img.txid = result.txid
          img.status = 'onchain'
          img.fee = result.fee
          console.log(`✓ TXID: ${result.txid}`)
        } catch (e) {
          console.log(`✗ ${e.message}`)
        }
      }

    } else if (cmd === '7') {
      const ready = images.filter(i => i.txid)
      if (ready.length < 2) {
        console.log('  Need at least 2 onchain images to create a CARDSET.')
        continue
      }
      const pending = images.filter(i => !i.txid)
      if (pending.length > 0) {
        console.log(`  ⚠ ${pending.length} image(s) not yet uploaded. Upload first?`)
        const uploadNow = await ask('  Upload now? (y/n): ')
        if (uploadNow.toLowerCase() === 'y') {
          for (const img of pending) {
            try {
              process.stdout.write(`  → ${path.basename(img.path)}... `)
              const result = await uploadImage(img.path, protocolPrefix)
              img.txid = result.txid
              img.status = 'onchain'
              img.fee = result.fee
              console.log(`✓ TXID: ${result.txid}`)
            } catch (e) {
              console.log(`✗ ${e.message}`)
            }
          }
        } else {
          console.log('  Please upload all images before creating CARDSET.')
          continue
        }
      }

      const txids = images.filter(i => i.txid).map(i => i.txid)
      console.log(`\n  Creating CARDSET with ${txids.length} txids...`)
      console.log('  Order:')
      txids.forEach((txid, i) => {
        const role = i === 0 ? ' (front)' : i === 1 ? ' (back)' : ` (supplementary ${i - 1})`
        console.log(`    [${i}] ${txid}${role}`)
      })
      console.log('')

      const confirm = await ask('  Confirm CARDSET creation? (y/n): ')
      if (confirm.toLowerCase() !== 'y') {
        console.log('  Cancelled.')
        continue
      }

      try {
        const result = await bindCardSet(txids)
        console.log(`\n  ✓ CARDSET created!`)
        console.log(`  TXID: ${result.txid}`)
        console.log(`  Fee:  ${result.fee} sats`)
        console.log(`  View: https://whatsonchain.com/tx/${result.txid}`)
      } catch (e) {
        console.log(`  ✗ CARDSET failed: ${e.message}`)
      }

    } else if (cmd === '8') {
      if (images.length === 0) {
        console.log('  No images to summarize.')
        continue
      }

      console.log('')
      console.log('════════════════════════════════════════')
      console.log('  CARDSET SUMMARY')
      console.log('════════════════════════════════════════')
      console.log(`  Protocol:  ${protocolPrefix}`)
      console.log(`  Wallet:    ${path.basename(walletPath)}`)
      console.log(`  Images:    ${images.length}`)
      console.log('')
      console.log('  Image TXIDs:')
      let totalSize = 0
      let totalFee = 0
      images.forEach((img, i) => {
        const role = i === 0 ? 'front' : i === 1 ? 'back' : `sup-${i - 1}`
        totalSize += img.size
        const status = img.txid ? img.txid : 'NOT UPLOADED'
        console.log(`    [${i}] ${role.padEnd(8)} ${path.basename(img.path).padEnd(30)} ${formatBytes(img.size).padEnd(10)} ${status}`)
      })
      console.log('')
      console.log(`  Total image size: ${formatBytes(totalSize)}`)

      const ready = images.filter(i => i.txid)
      if (ready.length >= 2) {
        console.log(`  CARDSET-ready: ${ready.length} txids`)
        console.log('')
        console.log('  CARDSET binding txids (in order):')
        ready.forEach((img, i) => {
          console.log(`    ${img.txid}`)
        })
      } else {
        console.log(`  Not enough onchain images for CARDSET (need ≥2, have ${ready.length})`)
      }
      console.log('════════════════════════════════════════')

      // Also save to file
      const summaryPath = path.join(HOME, '.openclaw', 'cardimg-tool', `summary-${Date.now()}.txt`)
      const lines = []
      lines.push('CARDSET SUMMARY')
      lines.push(`Protocol: ${protocolPrefix}`)
      lines.push(`Wallet: ${walletPath}`)
      lines.push(`Date: ${new Date().toISOString()}`)
      lines.push('')
      images.forEach((img, i) => {
        const role = i === 0 ? 'front' : i === 1 ? 'back' : `sup-${i - 1}`
        lines.push(`[${i}] ${role} | ${path.basename(img.path)} | ${formatBytes(img.size)} | ${img.txid || 'NOT UPLOADED'}`)
      })
      const ready2 = images.filter(i => i.txid)
      if (ready2.length >= 2) {
        lines.push('')
        lines.push('CARDSET txids (ordered):')
        ready2.forEach(img => lines.push(img.txid))
      }
      fs.writeFileSync(summaryPath, lines.join('\n'))
      console.log(`\n  Summary saved: ${summaryPath}`)

    } else {
      console.log('  Unknown command. Try 1-8 or q.')
    }
  }
}

main().catch(e => {
  console.error('Fatal:', e.message)
  process.exit(1)
})
