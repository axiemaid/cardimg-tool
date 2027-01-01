# cardimg-tool

CARDSET Builder dashboard — upload card images to BSV and create CARDSET bindings in one tool.

Port 3090. Uses `cardimg-explorer-wallet.json` for fees.

## Image Processing

Uploads are re-encoded to **JPEG q90 at full resolution** (no resize).

Previously, images were resized to max 2500px via PIL `thumbnail((2500, 2500), LANCZOS)` before JPEG q90 encoding. This discarded ~65% of pixels from 1200 DPI scans (2986×4264 → 1751×2500), destroying fine detail needed for grading and whitening detection.

To revert to resized output, add back to the PIL helper script:
```python
img.thumbnail((2500, 2500), Image.LANCZOS)
```

## Wallet

Uses `cardimg-explorer-wallet.json` (address: `1Kv1i7s16rfW8cT2FCMcT6C2uwqVBY23TE`).

Spent outpoints are tracked persistently in `spent-outpoints.json` to avoid reusing already-spent UTXOs.
