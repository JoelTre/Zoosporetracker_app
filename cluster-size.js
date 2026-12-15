// Pick an area in source-video pixels for either cluster-size limit.
let clusterSizeRequest = 0, clusterSizeTarget = null, clusterSizeStart = null, clusterSizeSquare = null, clusterSizeDragging = false, clusterSizeReady = false;
const clusterDialog = $('#clusterSizeDialog'), clusterOverlay = $('#clusterSizeSelection');
function clusterSizePoint(event) {
  const rect = clusterOverlay.getBoundingClientRect();
  return {x: Math.max(0, Math.min(clusterOverlay.width, (event.clientX - rect.left) * clusterOverlay.width / rect.width)), y: Math.max(0, Math.min(clusterOverlay.height, (event.clientY - rect.top) * clusterOverlay.height / rect.height))};
}
function updateClusterSize(end) {
  const dx = end.x - clusterSizeStart.x, dy = end.y - clusterSizeStart.y;
  const sx = dx < 0 ? -1 : 1, sy = dy < 0 ? -1 : 1;
  const side = Math.floor(Math.max(0, Math.min(Math.max(Math.abs(dx), Math.abs(dy)), sx > 0 ? clusterOverlay.width - clusterSizeStart.x : clusterSizeStart.x, sy > 0 ? clusterOverlay.height - clusterSizeStart.y : clusterSizeStart.y)));
  clusterSizeSquare = {x: clusterSizeStart.x, y: clusterSizeStart.y, sx, sy, side};
  const ctx = clusterOverlay.getContext('2d'); ctx.clearRect(0, 0, clusterOverlay.width, clusterOverlay.height);
  if (side) { ctx.strokeStyle = '#ffdc31'; ctx.lineWidth = Math.max(2, clusterOverlay.width / 500); ctx.strokeRect(clusterSizeStart.x, clusterSizeStart.y, sx * side, sy * side); }
  $('#saveClusterSize').disabled = !side;
  $('#clusterSizeStatus').textContent = side ? `${side} × ${side} pixels = ${side * side} pixels.` : 'Draw a square on the image.';
}
async function openClusterSize(target) {
  const name = $('#processFile').value, folder = dir;
  if (!name || !folder) { $('#processStatus').textContent = 'Select a video before choosing a cluster size.'; return; }
  const request = ++clusterSizeRequest; clusterSizeTarget = target; clusterSizeStart = clusterSizeSquare = null; clusterSizeReady = clusterSizeDragging = false;
  $('#clusterSizeTitle').textContent = `Select ${target === 'trackMin' ? 'minimum' : 'maximum'} cluster size`;
  $('#clusterSizeStatus').textContent = 'Loading first frame…'; $('#saveClusterSize').disabled = true;
  for (const canvas of [$('#clusterSizeFrame'), clusterOverlay]) canvas.width = canvas.height = 1;
  clusterDialog.showModal(); let input;
  try {
    const file = await (await folder.getFileHandle(name)).getFile(), m = await import('./mediabunny.mjs');
    input = new m.Input({formats:m.ALL_FORMATS, source:new m.BlobSource(file)});
    const track = await input.getPrimaryVideoTrack(); if (!track || !await track.canDecode()) throw new Error('Cannot decode this video.');
    const frame = await new m.CanvasSink(track,{poolSize:1}).getCanvas(await track.getFirstTimestamp());
    if (!frame) throw new Error('No first frame was found.'); if (request !== clusterSizeRequest) return;
    const canvas = $('#clusterSizeFrame'); canvas.width = clusterOverlay.width = frame.canvas.width; canvas.height = clusterOverlay.height = frame.canvas.height;
    canvas.getContext('2d').drawImage(frame.canvas,0,0); clusterSizeReady = true; $('#clusterSizeStatus').textContent = 'Draw a square on the image.';
  } catch (error) { if (request === clusterSizeRequest) $('#clusterSizeStatus').textContent = 'Could not load the first frame: ' + error.message; }
  finally { input?.dispose(); }
}
$('#selectTrackMin').onclick = () => openClusterSize('trackMin');
$('#selectTrackMax').onclick = () => openClusterSize('trackMax');
clusterOverlay.onpointerdown = event => { if (!clusterSizeReady || event.button !== 0) return; clusterSizeDragging = true; clusterSizeStart = clusterSizePoint(event); clusterOverlay.setPointerCapture(event.pointerId); updateClusterSize(clusterSizeStart); };
clusterOverlay.onpointermove = event => { if (clusterSizeDragging) updateClusterSize(clusterSizePoint(event)); };
clusterOverlay.onpointerup = event => { if (clusterSizeDragging) { updateClusterSize(clusterSizePoint(event)); clusterSizeDragging = false; } };
clusterOverlay.onpointercancel = () => { clusterSizeDragging = false; clusterSizeSquare = null; $('#saveClusterSize').disabled = true; clusterOverlay.getContext('2d').clearRect(0,0,clusterOverlay.width,clusterOverlay.height); $('#clusterSizeStatus').textContent = 'Draw a square on the image.'; };
$('#cancelClusterSize').onclick = () => clusterDialog.close();
clusterDialog.onclose = () => { clusterSizeRequest++; clusterSizeDragging = false; clusterSizeReady = false; };
$('#saveClusterSize').onclick = () => { if (!clusterSizeSquare?.side) return; $('#' + clusterSizeTarget).value = clusterSizeSquare.side ** 2; clusterDialog.close(); };
