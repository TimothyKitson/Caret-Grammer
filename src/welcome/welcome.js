const $ = (id) => document.getElementById(id);
const ask = (m) => new Promise((r) => chrome.runtime.sendMessage(m, r));

$('start').addEventListener('click', () => window.close());
$('settings').addEventListener('click', () => ask({ type: 'open-options' }));

// Offer the on-device AI only where it means something: a machine that can run
// it (ready, or able to download it). Elsewhere the card stays hidden and
// Caret just uses its server.
async function showOnDevice() {
  const edge = await ask({ type: 'edge-state' });
  if (!edge) return;
  const s = edge.status;
  if (s === 'available') {
    $('od-title').textContent = 'The AI is ready on your computer — free';
    $('od-note').textContent = 'Caret can check your writing with AI right on this device: free, private, and with no daily limit. It is on.';
    $('od-get').hidden = true;
    $('ondevice').hidden = false;
  } else if (s === 'downloadable' || s === 'downloading') {
    $('ondevice').hidden = false;
  }
}

$('od-get').addEventListener('click', async () => {
  const get = $('od-get'); const bar = $('od-bar'); const fill = $('od-fill');
  get.disabled = true; get.textContent = 'Downloading…'; bar.hidden = false;
  const poll = setInterval(async () => {
    const st = await ask({ type: 'edge-state' });
    if (st && typeof st.progress === 'number') fill.style.width = `${Math.round(st.progress * 100)}%`;
  }, 1200);
  const done = await ask({ type: 'prepare-edge' });
  clearInterval(poll);
  if (done && done.status === 'available') {
    fill.style.width = '100%';
    $('od-title').textContent = 'Done — the AI is ready on your computer';
    $('od-note').textContent = 'Free, private, and with no daily limit.';
    get.hidden = true;
  } else {
    get.disabled = false; get.textContent = 'Try again';
    $('od-note').textContent = (done && done.error) || "Couldn't download it. Caret will use its server instead.";
  }
});

showOnDevice();
